"""Integration tests for the CL-06 negative matrix gaps (ТЗ-03 Final Closure).

Complements the existing negative coverage (publications, CI verdicts, budgets,
leases, harness races) with the four scenarios that had no direct test:

1. an approving review of an older submission and stale evidence do not
   release a new submission (matrix row 1, review half);
2. a revoked harness token must not serve an idempotent replay (row 6);
3. a closed browser stream does not stop the harness: SSE reconnect delivers
   the missed events and REST restores the state (row 12);
4. an API "restart" (a fresh app instance over the same database) preserves
   history and repeats operations safely (row 13, service-layer analogue).

Requires a real PostgreSQL (``APPTREK_IT=1``); no SQLite fallback.
"""

import json
import pathlib
import socket
import threading
import time
import uuid

import httpx
import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select, text
from sqlalchemy.orm import sessionmaker
import uvicorn

from app import worker
from app.config import Settings
from app.main import create_app
from app.models.pipeline import OutboxEvent
from app.models.task import Task

BACKEND_DIR = pathlib.Path(__file__).resolve().parents[1]

pytestmark = pytest.mark.integration

OWNER_EMAIL = "owner@example.com"
OWNER_PASSWORD = "correct horse battery staple"
OWNER_HANDLE = "owner"
REVIEWER_EMAIL = "reviewer@example.com"
REVIEWER_PASSWORD = "another long password"
REVIEWER_HANDLE = "reviewer"

HARNESS_SCOPES = [
    "assignment:read",
    "assignment:claim",
    "submission:write",
    "blocker:write",
    "review:request",
]

DEFAULT_CRITERIA = [
    {
        "key": "unit-tests",
        "title": "Unit tests pass",
        "required": True,
        "evidence_kind": "manual",
    }
]

TRUNCATE = (
    "TRUNCATE TABLE "
    "idempotency_key, job, outbox_event, audit_event, "
    "login_attempt, login_challenge, "
    "totp_backup_code, api_token, session, invitation, "
    "membership, human_account, ai_profile, "
    "task_vote, decision, proposal, message_revision, "
    "message, discussion, instance_settings, "
    "task_event, evidence, approval, review, submission, "
    "run, assignment_blocker, assignment, spec_revision, "
    "task, project_policy, "
    "repository_metadata, model_budget, model_run, "
    "colleague_revision, colleague, model_config, "
    "model_provider, participant, project "
    "RESTART IDENTITY CASCADE"
)


@pytest.fixture(autouse=True)
def _clean_database(postgres_url: str):
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    command.upgrade(config, "head")
    engine = create_engine(postgres_url)
    try:
        with engine.begin() as connection:
            connection.execute(text(TRUNCATE))
    finally:
        engine.dispose()
    yield


@pytest.fixture
def settings(postgres_url: str) -> Settings:
    return Settings(
        database_url=postgres_url,
        app_secret_key="unit-test-secret-key-for-cl06",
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


# --------------------------------------------------------------------------- helpers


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


def _create_participant(
    client: TestClient,
    csrf: str,
    *,
    handle: str = REVIEWER_HANDLE,
    email: str = REVIEWER_EMAIL,
    password: str = REVIEWER_PASSWORD,
) -> str:
    response = client.post(
        "/api/v1/participants",
        json={
            "handle": handle,
            "display_name": handle.title(),
            "email": email,
            "password": password,
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["participant"]["id"]


def _add_member(
    client: TestClient,
    csrf: str,
    *,
    project_id: str,
    participant_id: str,
    role: str = "member",
) -> None:
    response = client.post(
        f"/api/v1/projects/{project_id}/members",
        json={"participant_id": participant_id, "role": role},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text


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
    idempotency_key: str | None = None,
) -> dict:
    headers = {"X-CSRF-Token": csrf}
    if idempotency_key is not None:
        headers["Idempotency-Key"] = idempotency_key
    response = client.post(
        f"/api/v1/projects/{project_id}/tasks",
        json={"title": title, "risk": "low", "autonomy": "a1", "formality": "l1"},
        headers=headers,
    )
    assert response.status_code == 201, response.text
    return response.json()["task"]


def _command(
    client: TestClient,
    csrf: str,
    task_id: str,
    command_name: str,
    expected_version: int,
    **extra,
):
    return client.post(
        f"/api/v1/tasks/{task_id}/commands",
        json={
            "command": command_name,
            "expected_version": expected_version,
            **extra,
        },
        headers={"X-CSRF-Token": csrf},
    )


def _spec(client: TestClient, csrf: str, task_id: str, expected_version: int):
    return client.post(
        f"/api/v1/tasks/{task_id}/spec-revisions",
        json={
            "body": "cl06 spec",
            "expected_version": expected_version,
            "criteria": DEFAULT_CRITERIA,
        },
        headers={"X-CSRF-Token": csrf},
    )


def _submission(
    client: TestClient,
    csrf: str,
    task_id: str,
    *,
    head_sha: str,
    summary: str = "implemented",
):
    return client.post(
        f"/api/v1/tasks/{task_id}/submissions",
        json={
            "summary": summary,
            "payload": {"files": ["app.py"], "head_sha": head_sha},
        },
        headers={"X-CSRF-Token": csrf},
    )


def _evidence(
    client: TestClient,
    csrf: str,
    task_id: str,
    submission_id: str,
):
    return client.post(
        f"/api/v1/tasks/{task_id}/evidence",
        json={
            "kind": "test",
            "uri_or_text": "pytest: passed",
            "submission_id": submission_id,
            "criterion": "unit-tests",
            "status": "passed",
        },
        headers={"X-CSRF-Token": csrf},
    )


def _review(
    app,
    *,
    task_id: str,
    submission_id: str,
    email: str = REVIEWER_EMAIL,
    password: str = REVIEWER_PASSWORD,
):
    with TestClient(app) as reviewer:
        csrf = _login(reviewer, email=email, password=password)
        response = reviewer.post(
            f"/api/v1/tasks/{task_id}/reviews",
            json={"submission_id": submission_id, "verdict": "approve"},
            headers={"X-CSRF-Token": csrf},
        )
        assert response.status_code == 201, response.text
        return response.json()


def _assignment_id(app, task_id: str) -> str:
    engine = create_engine(app.state.settings.database_url)
    try:
        with engine.begin() as connection:
            return str(
                connection.execute(
                    text(
                        "SELECT id FROM assignment "
                        "WHERE task_id = :t AND released_at IS NULL"
                    ),
                    {"t": task_id},
                ).scalar_one()
            )
    finally:
        engine.dispose()


def _issue_token(
    client: TestClient,
    csrf: str,
    *,
    project_id: str,
    assignment_id: str | None = None,
    name: str = "harness",
) -> dict:
    response = client.post(
        f"/api/v1/projects/{project_id}/tokens",
        json={
            "name": name,
            "scopes": HARNESS_SCOPES,
            "assignment_id": assignment_id,
            "expires_in_days": 7,
        },
        headers={
            "X-CSRF-Token": csrf,
            "Idempotency-Key": uuid.uuid4().hex,
        },
    )
    assert response.status_code == 201, response.text
    return response.json()


def _auth(raw_token: str) -> dict:
    return {"Authorization": f"Bearer {raw_token}"}


def _claim(
    client_or_http,
    raw_token: str,
    assignment_id: str,
    version: int,
    *,
    key: str | None = None,
):
    headers = {**_auth(raw_token), "Idempotency-Key": key or uuid.uuid4().hex}
    return client_or_http.post(
        f"/api/v1/harness/assignments/{assignment_id}/claim",
        json={"version": version},
        headers=headers,
    )


def _submit(
    client_or_http,
    raw_token: str,
    assignment_id: str,
    version: int,
    *,
    key: str | None = None,
):
    headers = {**_auth(raw_token), "Idempotency-Key": key or uuid.uuid4().hex}
    return client_or_http.post(
        f"/api/v1/harness/assignments/{assignment_id}/submissions",
        json={
            "version": version,
            "branch": "feature/harness",
            "head_sha": "abcdef1234567890",
            "criteria": [{"key": "unit-tests", "status": "passed"}],
            "evidence": [
                {
                    "kind": "test",
                    "uri_or_text": "pytest: 12 passed",
                    "criterion": "unit-tests",
                    "status": "passed",
                }
            ],
        },
        headers=headers,
    )


def _outbox_max_id(app) -> int:
    engine = create_engine(app.state.settings.database_url)
    try:
        with engine.connect() as connection:
            return int(
                connection.execute(
                    text("SELECT coalesce(max(id), 0) FROM outbox_event")
                ).scalar_one()
            )
    finally:
        engine.dispose()


def _sse_client(base_url: str) -> httpx.Client:
    return httpx.Client(
        base_url=base_url,
        timeout=httpx.Timeout(10.0, read=None),
    )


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
):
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


# --- row 1: stale review and stale evidence --------------------------------


def test_old_review_and_stale_evidence_do_not_release_a_new_submission(
    client, app
):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    reviewer_id = _create_participant(client, csrf)
    _add_member(
        client, csrf, project_id=project["id"], participant_id=reviewer_id
    )

    task = _create_task(client, csrf, project_id=project["id"])
    task_id = task["id"]
    assert _command(client, csrf, task_id, "plan", 1).status_code == 200
    assert (
        _command(
            client, csrf, task_id, "start", 2, assignee_participant_id=owner_id
        ).status_code
        == 200
    )
    assert _spec(client, csrf, task_id, 3).status_code == 201

    first = _submission(client, csrf, task_id, head_sha="a" * 40)
    assert first.status_code == 201, first.text
    first_id = first.json()["submission"]["id"]
    assert _evidence(client, csrf, task_id, first_id).status_code == 201
    assert _command(client, csrf, task_id, "submit_review", 4).status_code == 200
    _review(app, task_id=task_id, submission_id=first_id)

    assert (
        _command(client, csrf, task_id, "request_changes", 5).status_code == 200
    )

    # A reworked result with a new head: the old evidence row belongs to the
    # first submission and must not release the second one.
    second = _submission(client, csrf, task_id, head_sha="b" * 40)
    assert second.status_code == 201, second.text
    second_id = second.json()["submission"]["id"]

    stale = _command(client, csrf, task_id, "submit_review", 6)
    assert stale.status_code == 409, stale.text
    assert stale.json()["reason_code"] == "evidence_stale"

    assert _evidence(client, csrf, task_id, second_id).status_code == 201
    assert _command(client, csrf, task_id, "submit_review", 6).status_code == 200

    # The approving review of the first submission does not carry over: an
    # independent review of the exact new submission is still required.
    old_review = _command(client, csrf, task_id, "approve", 7)
    assert old_review.status_code == 409, old_review.text
    assert old_review.json()["reason_code"] == "invalid_transition"

    _review(app, task_id=task_id, submission_id=second_id)
    done = _command(client, csrf, task_id, "approve", 7)
    assert done.status_code == 200, done.text
    assert done.json()["task"]["state"] == "done"


# --- row 6: revoked token must not serve an idempotent replay ---------------


def test_revoked_harness_token_rejects_idempotent_replay(client, app, engine):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    task = _create_task(client, csrf, project_id=project["id"])
    assert _command(client, csrf, task["id"], "plan", 1).status_code == 200
    assert (
        _command(
            client,
            csrf,
            task["id"],
            "start",
            2,
            assignee_participant_id=owner_id,
        ).status_code
        == 200
    )
    assignment_id = _assignment_id(client.app, task["id"])
    issued = _issue_token(
        client, csrf, project_id=project["id"], assignment_id=assignment_id
    )
    raw = issued["raw_token"]
    key = uuid.uuid4().hex

    claimed = _claim(client, raw, assignment_id, 1, key=key)
    assert claimed.status_code == 200, claimed.text
    assert claimed.json()["assignment"]["status"] == "claimed"

    revoked = client.delete(
        f"/api/v1/projects/{project['id']}/tokens/{issued['token']['id']}",
        headers={"X-CSRF-Token": csrf},
    )
    assert revoked.status_code == 200, revoked.text

    # The same key and the same payload after revocation must be refused by
    # the auth gate: no cached success response, no state change.
    replay = _claim(client, raw, assignment_id, 1, key=key)
    assert replay.status_code == 403, replay.text
    assert replay.json()["reason_code"] == "token_revoked"

    with engine.connect() as connection:
        claim_token, version, assignments = connection.execute(
            text(
                "SELECT claim_token_id, version, "
                "(SELECT count(*) FROM assignment) "
                "FROM assignment WHERE id = :id"
            ),
            {"id": assignment_id},
        ).one()
        cached = connection.execute(
            text(
                "SELECT response_status FROM idempotency_key WHERE key = :key"
            ),
            {"key": key},
        ).scalar_one()
    assert str(claim_token) == issued["token"]["id"]
    assert version == 2
    assert assignments == 1
    # The original response stays stored, but it is only ever served to a
    # principal that still authenticates.
    assert cached == 200


# --- row 12: closed browser stream, harness continues, REST restores -------


def test_closed_browser_sse_reconnect_harness_continues_rest_restores(
    client, app, live_server
):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    task = _create_task(client, csrf, project_id=project["id"])
    task_id = task["id"]
    assert _command(client, csrf, task_id, "plan", 1).status_code == 200
    assert (
        _command(
            client, csrf, task_id, "start", 2, assignee_participant_id=owner_id
        ).status_code
        == 200
    )
    assert _spec(client, csrf, task_id, 3).status_code == 201
    assignment_id = _assignment_id(client.app, task_id)
    issued = _issue_token(
        client, csrf, project_id=project["id"], assignment_id=assignment_id
    )
    raw = issued["raw_token"]

    # The browser opens the stream, sees the history (drained to the current
    # outbox head), then closes it.
    with _sse_client(live_server) as browser:
        _login_http(browser, live_server)
        backlog = _outbox_max_id(client.app)
        thread, _opened, events, errors = _start_stream(
            browser, live_server, expected=backlog, headers={"Last-Event-ID": "0"}
        )
        thread.join(timeout=10)
        assert not errors, errors
        assert events
        assert [event["id"] for event in events][-1] == backlog
        last_id = events[-1]["id"]

    # With no stream open, the harness keeps working through its scoped token
    # and a cookie-less HTTP client (a closed browser does not stop it).
    with _sse_client(live_server) as harness:
        claimed = _claim(harness, raw, assignment_id, 1)
        assert claimed.status_code == 200, claimed.text
        submitted = _submit(harness, raw, assignment_id, 2)
        assert submitted.status_code == 201, submitted.text
        submission_id = submitted.json()["submission"]["id"]

        review_requested = harness.post(
            f"/api/v1/harness/submissions/{submission_id}/review",
            json={"version": 3},
            headers={**_auth(raw), "Idempotency-Key": uuid.uuid4().hex},
        )
        assert review_requested.status_code == 200, review_requested.text

        status = harness.get(
            f"/api/v1/harness/assignments/{assignment_id}/status",
            headers=_auth(raw),
        )
        assert status.status_code == 200, status.text
        body = status.json()
        assert body["submission"]["id"] == submission_id
        assert "independent_review" in body["waiting"]

    # The owner's REST view restores the same state without the stream.
    viewed = client.get(f"/api/v1/tasks/{task_id}")
    assert viewed.status_code == 200, viewed.text
    assert viewed.json()["task"]["state"] == "in_review"
    assert viewed.json()["task"]["id"] == task_id

    # Reconnecting with the stored cursor delivers the missed event exactly
    # once and without replaying anything already seen.
    with _sse_client(live_server) as browser:
        _login_http(browser, live_server)
        thread, _opened, resumed, errors = _start_stream(
            browser,
            live_server,
            expected=1,
            headers={"Last-Event-ID": str(last_id)},
        )
        thread.join(timeout=5)
        assert not errors, errors
        assert [event["type"] for event in resumed] == ["assignment.claimed"]
        assert all(event["id"] > last_id for event in resumed)


# --- row 13: restart preserves history and repeats safely -------------------


def test_api_restart_preserves_history_and_repeats_safely(
    client, settings, session_factory
):
    csrf, _owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    task_body = {
        "title": "Survives restart",
        "risk": "low",
        "autonomy": "a1",
        "formality": "l1",
    }
    first = client.post(
        f"/api/v1/projects/{project['id']}/tasks",
        json=task_body,
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": "cl06-restart-task"},
    )
    assert first.status_code == 201, first.text
    task_id = first.json()["task"]["id"]
    planned = client.post(
        f"/api/v1/tasks/{task_id}/commands",
        json={"command": "plan", "expected_version": 1},
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": "cl06-restart-plan"},
    )
    assert planned.status_code == 200, planned.text

    # "Restart": a brand new application instance over the same database.
    fresh_app = create_app(settings)
    with TestClient(fresh_app) as fresh:
        fresh_csrf = _login(fresh, email=OWNER_EMAIL, password=OWNER_PASSWORD)
        viewed = fresh.get(f"/api/v1/tasks/{task_id}")
        assert viewed.status_code == 200, viewed.text
        assert viewed.json()["task"]["title"] == task_body["title"]
        assert viewed.json()["task"]["version"] == 2

        events = fresh.get(f"/api/v1/tasks/{task_id}/events")
        assert events.status_code == 200, events.text
        journal = events.json()["events"]
        assert [event["command"] for event in journal] == ["create", "plan"]

        # The same idempotent request replayed against the new instance must
        # return the original task and not create a duplicate.
        replay = fresh.post(
            f"/api/v1/projects/{project['id']}/tasks",
            json=task_body,
            headers={
                "X-CSRF-Token": fresh_csrf,
                "Idempotency-Key": "cl06-restart-task",
            },
        )
        assert replay.status_code == 201, replay.text
        assert replay.json()["task"]["id"] == task_id

    with session_factory() as db:
        assert (
            db.execute(select(func.count()).select_from(Task)).scalar_one() == 1
        )
        total, published = db.execute(
            text(
                "SELECT count(*), count(*) FILTER (WHERE published_at IS NOT NULL) "
                "FROM outbox_event"
            )
        ).one()
    assert total >= 2

    # A fresh worker tick after the restart publishes the pending history
    # exactly once; a second tick repeats nothing.
    first_tick = worker.run_once(
        session_factory, settings=settings, worker_id="w-cl06-restart"
    )
    assert first_tick["published_events"] == total
    second_tick = worker.run_once(
        session_factory, settings=settings, worker_id="w-cl06-restart"
    )
    assert second_tick["published_events"] == 0
    with session_factory() as db:
        assert (
            db.execute(
                select(func.count())
                .select_from(OutboxEvent)
                .where(OutboxEvent.published_at.is_(None))
            ).scalar_one()
            == 0
        )


def test_lead_stdio_reads_live_summary_and_obeys_revocation(client, live_server, tmp_path):
    import os
    import subprocess
    import sys

    csrf, _ = _bootstrap(client)
    project = _create_project(client, csrf)["id"]
    task = _create_task(client, csrf, project_id=project, title="Проверка руководителя")
    tokens = f"/api/v1/projects/{project}/tokens"
    headers = {"X-CSRF-Token": csrf, "Idempotency-Key": uuid.uuid4().hex}
    issued = client.post(tokens, headers=headers,
                         json={"name": "lead", "scopes": ["coordination:read"]}).json()
    cfg = tmp_path / "coordination.json"
    cfg.write_text(json.dumps(dict(origin=live_server, project=project)), encoding="utf-8")
    env = {k: v for k, v in os.environ.items() if k.upper() in {
        "PATH", "SYSTEMROOT", "USERPROFILE", "HOME", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA",
    }}
    env["APPTREK_COORDINATION_TOKEN"] = issued["raw_token"]
    wire = b"".join(json.dumps(dict(jsonrpc="2.0", **msg)).encode() + b"\n" for msg in [
        dict(id=1, method="initialize", params={"protocolVersion": "2025-11-25"}),
        dict(method="notifications/initialized"),
        dict(id=2, method="tools/call", params={"name": "apptrek_project_brief"}),
    ])

    def read():
        result = subprocess.run(
            [sys.executable, "-I", str(BACKEND_DIR.parent / "scripts" / "colleague_bridge.py"),
             "mcp", str(cfg)], env=env, input=wire, capture_output=True, check=True, timeout=25)
        assert issued["raw_token"].encode() not in result.stdout + result.stderr
        return json.loads(result.stdout.splitlines()[-1])["result"]

    brief = json.loads(read()["content"][0]["text"])
    assert brief["tasks"][0]["id"] == task["id"]
    assert brief["tasks"][0]["attention"] == [["lead", "plan_task"]]
    assert client.delete(tokens + "/" + issued["token"]["id"],
                         headers={"X-CSRF-Token": csrf, "Idempotency-Key": uuid.uuid4().hex}).is_success
    assert read()["isError"] is True


def test_lead_commands_over_mcp_and_curl(client, live_server, monkeypatch):
    """Use a real HTTP server and curl. Substitute only SSH routing and the credential store."""
    import io
    import runpy
    import shlex
    import shutil
    import subprocess
    from types import SimpleNamespace

    curl = shutil.which("curl")
    if not curl:
        pytest.skip("local curl required")
    csrf, _ = _bootstrap(client)
    project = _create_project(client, csrf)["id"]
    _appoint_external(client, csrf, project)
    token = client.post(f"/api/v1/projects/{project}/tokens",
                        headers={"X-CSRF-Token": csrf, "Idempotency-Key": uuid.uuid4().hex},
                        json={"name": "lead", "scopes": ["lead:manage"]}).json()["raw_token"]
    folder = BACKEND_DIR.parent / "scripts"
    import os
    if "SystemRoot" not in os.environ:
        monkeypatch.setenv("SystemRoot", str(folder))
    query = runpy.run_path(str(folder / "windows_lead.py"))["query"]
    bridge = runpy.run_path(str(folder / "colleague_bridge.py"))

    def local(argv, **kwargs):
        assert token not in str(argv)
        command = shlex.split(argv[-1])
        assert command[0] == "/usr/bin/curl"
        command[0] = curl
        command[-1] = command[-1].replace("http://127.0.0.1:8000", live_server)
        kwargs.pop("creationflags")
        try:
            return subprocess.run(command, **kwargs)
        except subprocess.CalledProcessError as exc:
            pytest.fail(f"curl exited with {exc.returncode}")

    query.__globals__.update(PROJECT=project, subprocess=SimpleNamespace(run=local, CREATE_NO_WINDOW=0))

    def manage(route, body=None, key=None):
        return query(route, token.encode(), body, key)

    text = 'План "Задача"\nСтрока 2 — проверка'
    create = dict(method="tools/call", params={"name": "apptrek_lead_create", "arguments": {
        "operation_id": str(uuid.uuid4()), "title": "План", "description": text}})
    wire = b"".join(json.dumps(dict(jsonrpc="2.0", **msg)).encode() + b"\n" for msg in [
        dict(id=1, method="initialize", params={"protocolVersion": "2025-11-25"}),
        dict(method="notifications/initialized"),
        dict(id=2, method="tools/list"), dict(id=3, **create), dict(id=4, **create),
    ])
    output = io.BytesIO()
    initial = bridge["manage_call"](bridge["management_tools"]()[1], create["params"]["arguments"],
                                    project, manage)
    bridge["serve_lead"](None, project, io.BytesIO(wire), output, manage)
    assert token.encode() not in output.getvalue()
    replies = [json.loads(line)["result"] for line in output.getvalue().splitlines()]
    assert len(replies[1]["tools"]) == 5
    assert replies[2] == replies[3] and not replies[2].get("isError")
    task = json.loads(replies[2]["content"][0]["text"])["task"]
    assert task == initial["task"]
    details = manage("lead?task_id=" + task["id"])
    assert details["task"]["description"] == text
    assert details["actor_id"] == task["created_by"]


def test_external_preflight_with_live_api(client, app, live_server, engine):
    """Opt-in external client. Never mount project data or pass host secrets to Docker."""
    import os
    import subprocess
    import sys

    image = os.environ.get("APPTREK_TEST_PYTHON_IMAGE")
    if not image:
        pytest.skip("set APPTREK_TEST_PYTHON_IMAGE to a trusted local Python image ID")
    csrf, owner = _bootstrap(client)
    project = _create_project(client, csrf)["id"]
    task = _create_task(client, csrf, project_id=project)["id"]
    assert _command(client, csrf, task, "plan", 1).status_code == 200
    assert _command(client, csrf, task, "start", 2, assignee_participant_id=owner).status_code == 200
    assert _spec(client, csrf, task, 3).status_code == 201
    assignment = _assignment_id(app, task)
    headers = {"X-CSRF-Token": csrf, "Idempotency-Key": uuid.uuid4().hex}
    doc = client.post(
        f"/api/v1/projects/{project}/documents",
        json={"key": "readme", "title": "README", "content": "Тестовый документ\n# test"},
        headers={"X-CSRF-Token": csrf},
    ).json()["document"]
    token = client.post(
        f"/api/v1/projects/{project}/tokens",
        json={"name": "one-check", "scopes": ["assignment:claim", "assignment:read"],
              "assignment_id": assignment, "document_revision_ids": [doc["latest"]["id"]]},
        headers=headers,
    ).json()["raw_token"]
    env = {k: v for k, v in os.environ.items() if k.upper() in {
        "PATH", "SYSTEMROOT", "USERPROFILE", "HOME", "TEMP", "TMP", "APPDATA",
        "LOCALAPPDATA", "PROGRAMFILES", "PROGRAMDATA", "PATHEXT",
    }}
    env.update(APPTREK_URL=live_server, APPTREK_HARNESS_TOKEN=token)
    command_line = [
        sys.executable, "-I", str(BACKEND_DIR.parent / "scripts" / "executor_preflight.py"),
        "--project", project, "--assignment", assignment, "--version", "1", "--image", image,
    ]
    completed = subprocess.run(command_line, capture_output=True, timeout=60, env=env)
    assert completed.returncode == 0, completed.stderr
    result = json.loads(completed.stdout)
    assert result["documents"] == 1 and result["status"] == "recorded"
    assert result["version"] == 4
    repeat = subprocess.run(command_line, capture_output=True, timeout=30, env=env)
    assert repeat.returncode != 0
    with engine.connect() as conn:
        assert conn.scalar(text("select count(*) from submission")) == 0
        assert conn.scalar(text("select count(*) from evidence")) == 0
        assert conn.scalar(text("select count(*) from audit_event where action='assignment.preflight'")) == 1


def test_browser_l1(client, app, live_server):
    """Two fresh browser contexts, two projects, real REST writes. No live Git."""
    import os
    import subprocess
    from starlette.responses import FileResponse
    from starlette.staticfiles import StaticFiles

    if os.environ.get("APPTREK_TEST_BROWSER") != "1":
        pytest.skip("opt in with APPTREK_TEST_BROWSER=1 after building frontend")
    dist = BACKEND_DIR.parent / "frontend" / "dist"
    for directory in ("assets", "brand", "portraits"):
        app.mount(f"/{directory}", StaticFiles(directory=dist / directory))

    @app.get("/theme-init.js")
    def theme_init():
        return FileResponse(dist / "theme-init.js", media_type="text/javascript")

    @app.get("/{path:path}")
    def spa(path: str):
        return FileResponse(dist / "index.html")

    csrf, owner = _bootstrap(client)
    project = _create_project(client, csrf)["id"]
    other = _create_project(client, csrf, slug="unrelated")["id"]
    reviewer = _create_participant(client, csrf)
    _add_member(client, csrf, project_id=project, participant_id=reviewer)
    task = _create_task(client, csrf, project_id=project)["id"]
    assert _command(client, csrf, task, "plan", 1).status_code == 200
    assert _command(client, csrf, task, "start", 2, assignee_participant_id=owner).status_code == 200
    for key in ("guide", "excluded"):
        assert client.post(
            f"/api/v1/projects/{project}/documents",
            json={"key": key, "title": key, "content": "browser fixture"},
            headers={"X-CSRF-Token": csrf},
        ).status_code == 201
    data = {"origin": live_server, "project": project, "other": other, "task": task,
            "assignment": _assignment_id(app, task), "owner": [OWNER_EMAIL, OWNER_PASSWORD],
            "reviewer": [REVIEWER_EMAIL, REVIEWER_PASSWORD]}
    env = {k: v for k, v in os.environ.items() if k.upper() in {
        "PATH", "SYSTEMROOT", "USERPROFILE", "HOME", "TEMP", "TMP", "APPDATA",
        "LOCALAPPDATA", "PROGRAMFILES", "PROGRAMDATA", "PATHEXT", "NODE_PATH",
        "APPTREK_BROWSER_EXE", "PLAYWRIGHT_BROWSERS_PATH",
    }}
    result = subprocess.run(
        ["node", str(BACKEND_DIR / "tests" / "browser_l1.cjs")],
        input=json.dumps(data).encode(), capture_output=True, timeout=100, env=env,
    )
    assert result.returncode == 0, result.stderr.decode("utf-8", "replace")

def _appoint_external(client, csrf, project):
    headers = {"X-CSRF-Token": csrf}
    result = client.post("/api/v1/colleagues", headers=headers, json={
        "name": "Coordinator", "handle": "coord", "kind": "external"})
    assert result.status_code == 201, result.text
    who = result.json()["colleague"]["participant_id"]
    path = "/api/v1/projects/" + project
    assert client.post(path+"/members", headers=headers, json={"participant_id":who,"role":"member"}).status_code == 201
    current = client.get(path).json()["project"]
    change = {"candidate":who, "previous":current["lead_id"], "version":current["lead_version"]}
    result = client.put(path+"/lead", headers=headers, json=change)
    assert result.status_code == 200, result.text
    assert client.put(path+"/lead", headers=headers, json=change).status_code == 409
    return who
