"""Integration tests for the durable pipeline (ТЗ-02 stage C2).

Covers transactional outbox, once-only dispatch, concurrent job claims, lease
fencing/expiry, idempotency keys, SSE membership filtering/resume and stop/resume
events. Requires real PostgreSQL (``APPTREK_IT=1``); no SQLite fallback.
"""

import json
import pathlib
import socket
import threading
import time
import uuid

import httpx
import uvicorn

import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select, text
from sqlalchemy.orm import Session, sessionmaker

from app import worker
from app.config import Settings
from app.main import create_app
from app.models.audit import AuditEvent
from app.models.collab import Message
from app.models.collab import TaskVote
from app.models.participant import Participant
from app.models.pipeline import IdempotencyKey, Job, OutboxEvent
from app.models.task import Task
from app.models.work import TaskEvent
from app.services import jobs, outbox
from app.services import tasks as task_service
from app.services.auth import utcnow

BACKEND_DIR = pathlib.Path(__file__).resolve().parents[1]

pytestmark = pytest.mark.integration

OWNER_EMAIL = "owner@example.com"
OWNER_PASSWORD = "correct horse battery staple"
OWNER_HANDLE = "owner"
OTHER_EMAIL = "other@example.com"
OTHER_PASSWORD = "another long password"
OTHER_HANDLE = "other"


@pytest.fixture(autouse=True)
def _clean_database(postgres_url: str):
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    command.upgrade(config, "head")
    engine = create_engine(postgres_url)
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "TRUNCATE TABLE "
                    "idempotency_key, job, outbox_event, audit_event, "
                    "login_attempt, login_challenge, "
                    "totp_backup_code, api_token, session, invitation, "
                    "membership, human_account, ai_profile, "
                    "task_vote, decision, proposal, message_revision, "
                    "message, discussion, instance_settings, "
                    "task_event, evidence, approval, review, submission, "
                    "run, assignment, spec_revision, task, project_policy, "
                    "repository_metadata, model_budget, model_run, "
                    "colleague_revision, colleague, model_config, "
                    "model_provider, participant, project "
                    "RESTART IDENTITY CASCADE"
                )
            )
    finally:
        engine.dispose()
    yield


@pytest.fixture
def settings(postgres_url: str) -> Settings:
    return Settings(
        database_url=postgres_url,
        app_secret_key="unit-test-secret-key-for-totp",
        session_cookie_secure=False,
        trust_forwarded_for=True,
        argon2_time_cost=2,
        argon2_memory_cost=16384,
        argon2_parallelism=2,
        sse_poll_interval_seconds=0.05,
        sse_heartbeat_seconds=30.0,
        worker_poll_interval_seconds=0.05,
    )


@pytest.fixture
def app(settings: Settings):
    return create_app(settings)


@pytest.fixture
def engine(postgres_url: str):
    db_engine = create_engine(postgres_url)
    yield db_engine
    db_engine.dispose()


@pytest.fixture
def session_factory(engine):
    return sessionmaker(bind=engine, expire_on_commit=False)


@pytest.fixture
def client(app):
    with TestClient(app) as test_client:
        yield test_client


@pytest.fixture
def live_server(app):
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    config = uvicorn.Config(
        app,
        host="127.0.0.1",
        port=port,
        log_level="warning",
        lifespan="on",
    )
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 10
    while not server.started:
        assert time.monotonic() < deadline, "uvicorn did not start"
        time.sleep(0.05)
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        server.should_exit = True
        thread.join(timeout=10)


def _login(client: TestClient, *, email: str, password: str) -> str:
    response = client.post(
        "/api/v1/auth/login", json={"email": email, "password": password}
    )
    assert response.status_code == 200, response.text
    return response.json()["csrf_token"]


def _bootstrap(client: TestClient) -> tuple[str, str]:
    boot = client.post(
        "/api/v1/auth/bootstrap",
        json={
            "handle": OWNER_HANDLE,
            "display_name": "Owner",
            "email": OWNER_EMAIL,
            "password": OWNER_PASSWORD,
        },
    )
    assert boot.status_code == 201, boot.text
    owner_id = boot.json()["participant"]["id"]
    csrf = _login(client, email=OWNER_EMAIL, password=OWNER_PASSWORD)
    return csrf, owner_id


def _create_participant(client: TestClient, csrf: str) -> str:
    response = client.post(
        "/api/v1/participants",
        json={
            "handle": OTHER_HANDLE,
            "display_name": "Other",
            "email": OTHER_EMAIL,
            "password": OTHER_PASSWORD,
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["participant"]["id"]


def _create_project(
    client: TestClient, csrf: str, *, slug: str = "alpha"
) -> dict:
    response = client.post(
        "/api/v1/projects",
        json={"slug": slug, "name": slug.title()},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["project"]


def _create_task(
    client: TestClient,
    csrf: str,
    *,
    project_id: str,
    title: str = "Task",
    headers: dict | None = None,
) -> dict:
    response = client.post(
        f"/api/v1/projects/{project_id}/tasks",
        json={
            "title": title,
            "risk": "low",
            "autonomy": "a1",
            "formality": "l1",
        },
        headers={"X-CSRF-Token": csrf, **(headers or {})},
    )
    assert response.status_code == 201, response.text
    return response.json()["task"]


def _create_discussion(
    client: TestClient, csrf: str, *, project_id: str
) -> dict:
    response = client.post(
        f"/api/v1/projects/{project_id}/discussions",
        json={"title": "Design"},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["discussion"]


def _login_http(http: httpx.Client, base_url: str) -> None:
    response = http.post(
        f"{base_url}/api/v1/auth/login",
        json={"email": OWNER_EMAIL, "password": OWNER_PASSWORD},
    )
    assert response.status_code == 200, response.text


def _read_stream(
    http: httpx.Client,
    base_url: str,
    opened: threading.Event,
    events: list[dict],
    errors: list[BaseException],
    expected: int,
    *,
    headers: dict | None = None,
) -> None:
    current: dict[str, str] = {}
    try:
        with http.stream(
            "GET",
            f"{base_url}/api/v1/events/stream",
            headers=headers or {},
        ) as response:
            assert response.status_code == 200, response.text
            opened.set()
            for line in response.iter_lines():
                if line == "":
                    if "data" in current:
                        events.append(json.loads(current["data"]))
                        if len(events) >= expected:
                            break
                    current = {}
                elif line.startswith(":"):
                    continue
                else:
                    field, _, value = line.partition(":")
                    if value.startswith(" "):
                        value = value[1:]
                    current[field.strip()] = value
    except BaseException as exc:  # noqa: BLE001 - surfaced by the test
        errors.append(exc)
        opened.set()


def _start_stream(
    http: httpx.Client,
    base_url: str,
    *,
    expected: int,
    headers: dict | None = None,
) -> tuple[threading.Thread, threading.Event, list[dict], list[BaseException]]:
    opened = threading.Event()
    events: list[dict] = []
    errors: list[BaseException] = []
    thread = threading.Thread(
        target=_read_stream,
        args=(http, base_url, opened, events, errors, expected),
        kwargs={"headers": headers},
        daemon=True,
    )
    thread.start()
    assert opened.wait(5), "SSE stream did not open"
    return thread, opened, events, errors


def _sse_client(base_url: str) -> httpx.Client:
    return httpx.Client(
        base_url=base_url,
        timeout=httpx.Timeout(10.0, read=None),
    )


def test_outbox_event_rolls_back_with_domain_change(
    client, engine, session_factory
):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)

    with session_factory() as db:
        actor = db.get(Participant, uuid.UUID(owner_id))
        assert actor is not None
        task = task_service.create_task(
            db,
            actor=actor,
            project_id=uuid.UUID(project["id"]),
            title="Rolled back",
            description=None,
            risk="low",
            autonomy="a1",
            formality="l1",
            now=utcnow(),
        )
        task_id = task.id
        assert db.execute(
            select(func.count()).select_from(OutboxEvent)
        ).scalar_one() == 1
        db.rollback()

    with session_factory() as db:
        assert db.get(Task, task_id) is None
        assert db.execute(
            select(func.count()).select_from(OutboxEvent)
        ).scalar_one() == 0


def test_outbox_dispatches_once_and_retries_failures(session_factory):
    with session_factory() as db:
        event = outbox.record_event(
            db,
            aggregate_type="test",
            aggregate_id="1",
            event_type="test.event",
            payload={"value": 1},
        )
        event_id = event.id
        db.commit()

    def broken(_event):
        raise RuntimeError("subscriber down")

    with session_factory() as db:
        assert outbox.dispatch_pending(db, subscribers=[broken]) == 0
        row = db.get(OutboxEvent, event_id)
        assert row.published_at is None
        assert row.attempts == 1
        assert "subscriber down" in (row.last_error or "")

    seen: list[int] = []
    with session_factory() as db:
        assert outbox.dispatch_pending(
            db, subscribers=[lambda event: seen.append(event.id)]
        ) == 1
        assert outbox.dispatch_pending(
            db, subscribers=[lambda event: seen.append(event.id)]
        ) == 0
        row = db.get(OutboxEvent, event_id)
        assert row.published_at is not None
        assert row.attempts == 1
    assert seen == [event_id]


def test_concurrent_claims_get_distinct_jobs(session_factory):
    with session_factory() as db:
        first = jobs.enqueue_job(db, kind="noop", payload={"n": 1})
        second = jobs.enqueue_job(db, kind="noop", payload={"n": 2})
        first_id, second_id = first.id, second.id
        db.commit()

    barrier = threading.Barrier(2)
    results: list[tuple[str, str, int]] = []
    errors: list[BaseException] = []

    def claim(worker_id: str) -> None:
        try:
            with session_factory() as db:
                barrier.wait(timeout=5)
                job = jobs.claim_job(
                    db, worker_id=worker_id, lease_ttl_seconds=60
                )
                if job is not None:
                    results.append((worker_id, str(job.id), job.lease_epoch))
        except BaseException as exc:  # noqa: BLE001 - surfaced by the test
            errors.append(exc)

    threads = [
        threading.Thread(target=claim, args=("w1",)),
        threading.Thread(target=claim, args=("w2",)),
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=10)

    assert not errors, errors
    assert len(results) == 2
    claimed_ids = {row[1] for row in results}
    assert claimed_ids == {str(first_id), str(second_id)}
    assert {row[0] for row in results} == {"w1", "w2"}
    assert all(row[2] == 1 for row in results)

    with session_factory() as db:
        assert (
            jobs.claim_job(db, worker_id="w3", lease_ttl_seconds=60) is None
        )


def test_stale_epoch_cannot_complete_job(session_factory):
    from datetime import timedelta

    moment = utcnow()
    with session_factory() as db:
        job = jobs.enqueue_job(db, kind="noop", now=moment)
        job_id = job.id
        db.commit()

    with session_factory() as db:
        claimed = jobs.claim_job(
            db, worker_id="worker-a", lease_ttl_seconds=60, now=moment
        )
        assert claimed is not None
        first_epoch = claimed.lease_epoch

    later = moment + timedelta(seconds=120)
    with session_factory() as db:
        assert jobs.reconcile_expired_leases(db, now=later) == 1
        pending = db.get(Job, job_id)
        assert pending.status == "pending"
        assert pending.attempts == 1

    with session_factory() as db:
        second = jobs.claim_job(
            db,
            worker_id="worker-b",
            lease_ttl_seconds=60,
            now=later + timedelta(seconds=10),
        )
        assert second is not None
        assert second.lease_epoch == first_epoch + 1

    with session_factory() as db:
        with pytest.raises(Exception) as excinfo:
            jobs.succeed_job(
                db,
                job_id=job_id,
                worker_id="worker-a",
                lease_epoch=first_epoch,
                now=later + timedelta(seconds=20),
            )
        db.rollback()
        error = excinfo.value
        assert getattr(error, "status_code", None) == 409
        assert getattr(error, "reason_code", None) == "stale_lease"

    with session_factory() as db:
        row = db.get(Job, job_id)
        assert row.status == "running"
        assert row.lease_owner == "worker-b"
        assert row.lease_epoch == first_epoch + 1


def test_expired_lease_retries_then_fails_with_audit(session_factory):
    from datetime import timedelta

    moment = utcnow()
    with session_factory() as db:
        job = jobs.enqueue_job(
            db, kind="noop", max_attempts=2, now=moment
        )
        job_id = job.id
        db.commit()

    with session_factory() as db:
        assert jobs.claim_job(
            db, worker_id="w1", lease_ttl_seconds=60, now=moment
        ) is not None
    with session_factory() as db:
        later = moment + timedelta(seconds=120)
        assert jobs.reconcile_expired_leases(db, now=later) == 1
        row = db.get(Job, job_id)
        assert row.status == "pending"
        assert row.attempts == 1
        assert row.last_error == "lease expired"

    with session_factory() as db:
        assert jobs.claim_job(
            db,
            worker_id="w2",
            lease_ttl_seconds=60,
            now=later + timedelta(seconds=10),
        ) is not None
    with session_factory() as db:
        final = later + timedelta(seconds=400)
        assert jobs.reconcile_expired_leases(db, now=final) == 1
        row = db.get(Job, job_id)
        assert row.status == "failed"
        assert row.attempts == 2
        audit = db.execute(
            select(AuditEvent).where(
                AuditEvent.action == "job.failed",
                AuditEvent.target_id == str(job_id),
            )
        ).scalar_one()
        assert audit.result == "error"
        assert audit.details["attempts"] == 2


def test_idempotency_replays_and_conflicts(client, session_factory):
    csrf, _owner = _bootstrap(client)
    project = _create_project(client, csrf)

    task_body = {
        "title": "Idempotent task",
        "risk": "low",
        "autonomy": "a1",
        "formality": "l1",
    }
    first = client.post(
        f"/api/v1/projects/{project['id']}/tasks",
        json=task_body,
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": "task-key"},
    )
    assert first.status_code == 201, first.text
    replay = client.post(
        f"/api/v1/projects/{project['id']}/tasks",
        json=task_body,
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": "task-key"},
    )
    assert replay.status_code == 201, replay.text
    assert replay.json() == first.json()
    conflict = client.post(
        f"/api/v1/projects/{project['id']}/tasks",
        json={**task_body, "title": "Different"},
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": "task-key"},
    )
    assert conflict.status_code == 409
    assert conflict.json()["reason_code"] == "idempotency_conflict"

    task = first.json()["task"]
    command_body = {"command": "plan", "expected_version": 1}
    planned = client.post(
        f"/api/v1/tasks/{task['id']}/commands",
        json=command_body,
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": "command-key"},
    )
    assert planned.status_code == 200, planned.text
    planned_replay = client.post(
        f"/api/v1/tasks/{task['id']}/commands",
        json=command_body,
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": "command-key"},
    )
    assert planned_replay.status_code == 200, planned_replay.text
    assert planned_replay.json() == planned.json()
    command_conflict = client.post(
        f"/api/v1/tasks/{task['id']}/commands",
        json={"command": "plan", "expected_version": 2},
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": "command-key"},
    )
    assert command_conflict.status_code == 409
    assert command_conflict.json()["reason_code"] == "idempotency_conflict"

    discussion = _create_discussion(client, csrf, project_id=project["id"])
    message_body = {"expected_version": 1, "body": "hello"}
    message = client.post(
        f"/api/v1/discussions/{discussion['id']}/messages",
        json=message_body,
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": "message-key"},
    )
    assert message.status_code == 201, message.text
    message_replay = client.post(
        f"/api/v1/discussions/{discussion['id']}/messages",
        json=message_body,
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": "message-key"},
    )
    assert message_replay.status_code == 201, message_replay.text
    assert message_replay.json() == message.json()

    vote_task = _create_task(
        client, csrf, project_id=project["id"], title="Voted"
    )
    vote = client.post(
        f"/api/v1/tasks/{vote_task['id']}/votes",
        json={"weight": 1},
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": "vote-key"},
    )
    assert vote.status_code == 200, vote.text
    vote_replay = client.post(
        f"/api/v1/tasks/{vote_task['id']}/votes",
        json={"weight": 1},
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": "vote-key"},
    )
    assert vote_replay.status_code == 200, vote_replay.text
    assert vote_replay.json() == vote.json()
    vote_conflict = client.post(
        f"/api/v1/tasks/{vote_task['id']}/votes",
        json={"weight": 2},
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": "vote-key"},
    )
    assert vote_conflict.status_code == 409
    assert vote_conflict.json()["reason_code"] == "idempotency_conflict"

    with session_factory() as db:
        assert db.execute(
            select(func.count()).select_from(Task)
        ).scalar_one() == 2
        assert db.execute(
            select(func.count()).select_from(Message)
        ).scalar_one() == 1
        assert db.execute(
            select(func.count()).select_from(TaskVote)
        ).scalar_one() == 1
        assert db.execute(
            select(func.count())
            .select_from(TaskEvent)
            .where(TaskEvent.command == "plan")
        ).scalar_one() == 1
        assert db.execute(
            select(func.count()).select_from(IdempotencyKey)
        ).scalar_one() == 4
        cached_message = db.get(IdempotencyKey, "message-key").response_body
        assert "body" not in cached_message["message"]


def test_jobs_api_is_instance_admin_only(client, app, session_factory):
    csrf, _owner = _bootstrap(client)
    with session_factory() as db:
        job = jobs.enqueue_job(db, kind="noop", payload={"value": 1})
        job_id = job.id
        db.commit()

    listing = client.get("/api/v1/jobs")
    assert listing.status_code == 200, listing.text
    assert [row["id"] for row in listing.json()["jobs"]] == [str(job_id)]

    fetched = client.get(f"/api/v1/jobs/{job_id}")
    assert fetched.status_code == 200, fetched.text
    assert fetched.json()["job"]["kind"] == "noop"
    assert fetched.json()["job"]["status"] == "pending"

    _create_participant(client, csrf)
    with TestClient(app) as other_client:
        _login(other_client, email=OTHER_EMAIL, password=OTHER_PASSWORD)
        denied = other_client.get("/api/v1/jobs")
        assert denied.status_code == 403


def test_worker_registers_handlers_and_fails_unknown_kinds(
    session_factory, settings, monkeypatch
):
    seen: list[int] = []

    def echo(_db, job, **_kwargs) -> None:
        seen.append(job.payload["value"])

    monkeypatch.setitem(worker.JOB_HANDLERS, "echo", echo)

    with session_factory() as db:
        ok = jobs.enqueue_job(db, kind="echo", payload={"value": 7})
        unknown = jobs.enqueue_job(db, kind="missing")
        ok_id, unknown_id = ok.id, unknown.id
        db.commit()

    counters = worker.run_once(
        session_factory, settings=settings, worker_id="worker-test"
    )
    assert counters["processed_jobs"] == 2
    assert seen == [7]

    with session_factory() as db:
        assert db.get(Job, ok_id).status == "succeeded"
        failed = db.get(Job, unknown_id)
        assert failed.status == "failed"
        assert failed.attempts == 1
        audit = db.execute(
            select(AuditEvent).where(
                AuditEvent.action == "job.failed",
                AuditEvent.target_id == str(unknown_id),
            )
        ).scalar_one()
        assert audit.reason == "not_retryable"
        assert audit.details["kind"] == "missing"


def test_sse_filters_by_membership_and_delivers_live(
    client, app, live_server
):
    csrf, _owner = _bootstrap(client)
    project_a = _create_project(client, csrf, slug="alpha")
    _create_participant(client, csrf)

    with TestClient(app) as other_client:
        other_csrf = _login(
            other_client, email=OTHER_EMAIL, password=OTHER_PASSWORD
        )
        project_b = _create_project(other_client, other_csrf, slug="beta")

        with _sse_client(live_server) as http:
            _login_http(http, live_server)
            thread, _opened, events, errors = _start_stream(
                http, live_server, expected=1
            )

            beta_task = _create_task(
                other_client, other_csrf, project_id=project_b["id"],
                title="Beta",
            )
            assert beta_task["state"] == "idea"
            alpha = _create_task(
                client, csrf, project_id=project_a["id"], title="Alpha"
            )
            started = time.monotonic()

            thread.join(timeout=5)
            assert not thread.is_alive(), "SSE stream did not deliver an event"
            assert not errors, errors
            assert events
            elapsed = time.monotonic() - started
            assert elapsed < 2.0, f"event took {elapsed:.2f}s"
            assert events[0]["project_id"] == project_a["id"]
            assert events[0]["type"] == "task.created"
            assert events[0]["payload"]["task_id"] == alpha["id"]
            assert all(
                event["project_id"] != project_b["id"] for event in events
            )


def test_sse_resume_uses_last_event_id_without_duplicates(
    client, live_server
):
    csrf, _owner = _bootstrap(client)
    project = _create_project(client, csrf)
    _create_task(client, csrf, project_id=project["id"], title="one")
    _create_task(client, csrf, project_id=project["id"], title="two")

    with _sse_client(live_server) as http:
        _login_http(http, live_server)
        thread, _opened, first_events, errors = _start_stream(
            http, live_server, expected=2, headers={"Last-Event-ID": "0"}
        )
        thread.join(timeout=5)
        assert not thread.is_alive()
        assert not errors, errors
        assert len(first_events) == 2
        first_ids = [event["id"] for event in first_events]
        assert first_ids == sorted(first_ids)

        third = _create_task(
            client, csrf, project_id=project["id"], title="three"
        )
        last_id = first_ids[-1]

        thread, _opened, resumed, errors = _start_stream(
            http,
            live_server,
            expected=1,
            headers={"Last-Event-ID": str(last_id)},
        )
        thread.join(timeout=5)
        assert not thread.is_alive()
        assert not errors, errors
        assert len(resumed) == 1
        assert resumed[0]["id"] > last_id
        assert resumed[0]["payload"]["task_id"] == third["id"]
        assert not set(event["id"] for event in resumed) & set(first_ids)


def test_stop_and_resume_are_journalled_and_streamed(
    client, live_server, session_factory
):
    csrf, _owner = _bootstrap(client)
    project = _create_project(client, csrf)

    with _sse_client(live_server) as http:
        _login_http(http, live_server)
        thread, _opened, events, errors = _start_stream(
            http, live_server, expected=2
        )

        stopped = client.post(
            "/api/v1/admin/stop",
            json={
                "scope": "project",
                "id": project["id"],
                "reason": "maintenance",
            },
            headers={"X-CSRF-Token": csrf},
        )
        assert stopped.status_code == 200, stopped.text
        resumed = client.post(
            "/api/v1/admin/resume",
            json={"scope": "project", "id": project["id"]},
            headers={"X-CSRF-Token": csrf},
        )
        assert resumed.status_code == 200, resumed.text

        thread.join(timeout=5)
        assert not thread.is_alive(), "stop/resume events were not streamed"
        assert not errors, errors
        assert [event["type"] for event in events] == [
            "admin.stopped",
            "admin.resumed",
        ]
        assert all(event["project_id"] == project["id"] for event in events)

    with session_factory() as db:
        rows = list(
            db.execute(
                select(OutboxEvent)
                .where(OutboxEvent.project_id == project["id"])
                .order_by(OutboxEvent.id)
            ).scalars()
        )
        assert [row.event_type for row in rows] == [
            "admin.stopped",
            "admin.resumed",
        ]
