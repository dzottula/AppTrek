"""DOG-01.5 concurrency regressions (H1, H2, H4).

Every scenario below runs two real PostgreSQL sessions and synchronises them
through an observable database state: the blocked backend is verified via
``pg_blocking_pids`` before the counterpart transaction commits — never by
sleep alone.

* H1 — ``start`` with an implicit team coder must re-read the task under the
  row lock and refuse a stale version (``stale_version``), never accept the
  pre-lock snapshot.
* H2 — lifecycle operations (archive/disable), harness L1 steps (claim,
  renew, submit), assignment token issuance, task start (explicit and
  implicit) and lead start all follow one lock order (installation ->
  project -> Colleague -> Participant -> Task -> Assignment): no deadlock,
  no 5xx, sequential completion or a domain refusal, no new assignments to
  disabled/archived executors and no work continuing on a released
  assignment.
* H4 — colleague repair takes the mention-registry advisory lock before any
  colleague row lock, so it cannot deadlock with PATCH/PUT (registry first,
  rows second).

Requires a real PostgreSQL (``APPTREK_IT=1``).
"""

import pathlib
import threading
import time
import uuid
from types import SimpleNamespace

import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select, text
from sqlalchemy.orm import sessionmaker

from app.config import Settings
from app.core.errors import DomainError
from app.models.auth import ApiToken
from app.models.gateway import Colleague
from app.models.participant import Participant
from app.models.project import Project
from app.services import colleague_lifecycle, harness, participants, project_lead, tasks
from app.services.auth import utcnow

BACKEND_DIR = pathlib.Path(__file__).resolve().parents[1]

pytestmark = pytest.mark.integration

OWNER_EMAIL = "owner@example.com"
OWNER_PASSWORD = "correct horse battery staple"
OWNER_HANDLE = "owner"

FAKE_BASE_URL = "http://127.0.0.1:9999/v1"
MODEL = "qwen4-35b-a3b"

HARNESS_SCOPES = [
    "assignment:read",
    "assignment:claim",
    "submission:write",
    "blocker:write",
    "review:request",
]

TRUNCATE = (
    "TRUNCATE TABLE "
    "idempotency_key, job, outbox_event, audit_event, plan_login, "
    "operation_observation, chat_plan, login_attempt, login_challenge, "
    "totp_backup_code, api_token, session, invitation, membership, "
    "human_account, ai_profile, task_vote, decision, proposal, "
    "message_revision, message, discussion, instance_settings, "
    "task_event, evidence, approval, review, submission, run, "
    "assignment_blocker, assignment, spec_revision, task, project_policy, "
    "repository_metadata, model_budget, model_run, colleague_tool_call, "
    "context_manifest, task_proposal, colleague_run, document_revision, "
    "document, colleague_revision, colleague, model_config, "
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
        app_secret_key="unit-test-secret-key-for-dog015-concurrency",
        session_cookie_secure=False,
        trust_forwarded_for=True,
        argon2_time_cost=2,
        argon2_memory_cost=16384,
        argon2_parallelism=2,
        gateway_egress_allowlist="127.0.0.1:9999",
    )


@pytest.fixture
def app(settings: Settings):
    from app.main import create_app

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


# ------------------------------------------------------------------ helpers


def _login(client: TestClient, *, email: str, password: str) -> str:
    response = client.post(
        "/api/v1/auth/login", json={"email": email, "password": password}
    )
    assert response.status_code == 200, response.text
    return response.json()["csrf_token"]


def _bootstrap(client: TestClient) -> tuple[str, str]:
    response = client.post(
        "/api/v1/auth/bootstrap",
        json={
            "handle": OWNER_HANDLE,
            "display_name": "Owner",
            "email": OWNER_EMAIL,
            "password": OWNER_PASSWORD,
        },
    )
    assert response.status_code == 201, response.text
    owner_id = response.json()["participant"]["id"]
    csrf = _login(client, email=OWNER_EMAIL, password=OWNER_PASSWORD)
    return csrf, owner_id


def _create_colleague(client: TestClient, csrf: str, handle: str = "worker") -> dict:
    response = client.post(
        "/api/v1/colleagues",
        json={
            "name": handle.title(),
            "handle": handle,
            "role": "developer",
            "kind": "external",
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["colleague"]


def _create_project(client: TestClient, csrf: str, slug: str = "alpha") -> dict:
    response = client.post(
        "/api/v1/projects",
        json={"slug": slug, "name": slug.title()},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["project"]


def _add_member(client: TestClient, csrf: str, *, project_id: str, participant_id: str):
    response = client.post(
        f"/api/v1/projects/{project_id}/members",
        json={"participant_id": participant_id, "role": "member"},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text


def _create_task(client: TestClient, csrf: str, *, project_id: str) -> dict:
    response = client.post(
        f"/api/v1/projects/{project_id}/tasks",
        json={"title": "Task", "risk": "low", "autonomy": "a1", "formality": "l1"},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["task"]


def _command(client: TestClient, csrf: str, task_id: str, name: str, version: int, **extra):
    response = client.post(
        f"/api/v1/tasks/{task_id}/commands",
        json={"command": name, "expected_version": version, **extra},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 200, response.text
    return response


def _set_team(
    client: TestClient, csrf: str, task_id: str, version: int, coder: str, manager: str
):
    response = client.patch(
        f"/api/v1/tasks/{task_id}",
        json={"expected_version": version, "team": {"manager": manager, "coder": coder}},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 200, response.text


def _spec(client: TestClient, csrf: str, task_id: str, expected_version: int, *, criteria=False) -> dict:
    response = client.post(
        f"/api/v1/tasks/{task_id}/spec-revisions",
        json={"body": "spec", "expected_version": expected_version,
              "criteria": [{"key": "docs", "title": "Check docs"}] if criteria else []},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["spec_revision"]


def _issue_token(client: TestClient, csrf: str, *, project_id: str, assignment_id: str):
    response = client.post(
        f"/api/v1/projects/{project_id}/tokens",
        json={
            "name": "harness",
            "scopes": HARNESS_SCOPES,
            "assignment_id": assignment_id,
            "expires_in_days": 7,
        },
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": uuid.uuid4().hex},
    )
    assert response.status_code == 201, response.text
    return response.json()["raw_token"]


def _query(app, sql: str, params: dict | None = None):
    db_engine = create_engine(app.state.settings.database_url)
    try:
        with db_engine.begin() as connection:
            return [
                tuple(row) for row in connection.execute(text(sql), params or {}).all()
            ]
    finally:
        db_engine.dispose()


def _exec(db_engine, sql: str, params: dict | None = None) -> None:
    with db_engine.begin() as connection:
        connection.execute(text(sql), params or {})


def _exec_query(db_engine, sql: str, params: dict | None = None):
    with db_engine.begin() as connection:
        return [
            tuple(row) for row in connection.execute(text(sql), params or {}).all()
        ]


def _wait_blocked(db_engine, pid: int, timeout: float = 30.0) -> bool:
    """True once ``pid`` is verifiably blocked by another PostgreSQL backend."""

    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        rows = _exec_query(
            db_engine, "SELECT array_length(pg_blocking_pids(:p), 1)", {"p": pid}
        )
        if rows[0][0]:
            return True
        time.sleep(0.05)
    return False


def _wait_relation_lock(db_engine, pid: int, relation: str, timeout: float = 30.0) -> bool:
    """True once ``pid`` holds a granted lock on ``relation`` — observable
    proof that the transaction entered its critical section."""

    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        rows = _exec_query(
            db_engine,
            "SELECT count(*) FROM pg_locks "
            "WHERE pid = :p AND granted AND relation = to_regclass(:rel)",
            {"p": pid, "rel": relation},
        )
        if rows[0][0]:
            return True
        time.sleep(0.02)
    return False


def _wait_held(box: dict, timeout: float = 30.0) -> bool:
    """A table lock can be a plain pre-read. Wait for the service to return."""
    return box["held"].wait(timeout) and "error" not in box


def _run_in_session(session_factory, fn, hold_event=None):
    """Run ``fn(db)`` in a dedicated session/thread; expose pid and outcome.

    With ``hold_event`` the transaction stays open (locks held) until the
    test sets the event — deterministic ordering without sleeps.
    """

    box: dict = {"held": threading.Event()}

    def target():
        db = session_factory()
        try:
            box["pid"] = db.execute(text("SELECT pg_backend_pid()")).scalar()
            box["result"] = fn(db)
            if hold_event is not None:
                box["held"].set()
                if not hold_event.wait(timeout=120):
                    box["error"] = TimeoutError("hold event timed out")
            db.commit()
        except BaseException as exc:  # noqa: BLE001 - forwarded to the test
            box["error"] = exc
            box["held"].set()
            db.rollback()
        finally:
            db.close()

    thread = threading.Thread(target=target, daemon=True)
    thread.start()
    return thread, box


def _wait_pid(box: dict, timeout: float = 10.0) -> int:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if "pid" in box:
            return box["pid"]
        time.sleep(0.02)
    raise AssertionError("session thread never reported its backend pid")


def _principal(db, token_row, issuer):
    return harness.HarnessPrincipal(
        token=token_row, participant=issuer, scopes=frozenset(HARNESS_SCOPES)
    )


def _assignment_row(app, task_id: str):
    rows = _query(
        app,
        "SELECT id, version, claim_token_id, released_at, claimed_at, "
        "lease_expires_at FROM assignment WHERE task_id = :t "
        "ORDER BY assigned_at DESC",
        {"t": task_id},
    )
    return rows[0] if rows else None


def _started_chain(client: TestClient, csrf: str, handle: str, *, criteria=False):
    """External colleague + project + started task + spec + bound token."""

    colleague = _create_colleague(client, csrf, handle=handle)
    project = _create_project(client, csrf, slug=f"{handle.replace('_', '')}-p")
    _add_member(
        client,
        csrf,
        project_id=project["id"],
        participant_id=colleague["participant_id"],
    )
    task = _create_task(client, csrf, project_id=project["id"])
    _command(client, csrf, task["id"], "plan", 1)
    _command(
        client,
        csrf,
        task["id"],
        "start",
        2,
        assignee_participant_id=colleague["participant_id"],
    )
    spec = _spec(client, csrf, task["id"], 3, criteria=criteria)
    assignment_id = str(_assignment_row(client.app, task["id"])[0])
    raw_token = _issue_token(
        client, csrf, project_id=project["id"], assignment_id=assignment_id
    )
    return colleague, project, task, spec, assignment_id, raw_token


def _claim_committed(session_factory, settings, assignment_uuid):
    """Commit a claim so renew/submit have an active lease to work on."""

    db = session_factory()
    try:
        token_row = db.execute(
            select(ApiToken).where(ApiToken.assignment_id == assignment_uuid)
        ).scalar_one()
        issuer = db.get(Participant, token_row.participant_id)
        harness.claim_assignment(
            db,
            principal=_principal(db, token_row, issuer),
            assignment_id=assignment_uuid,
            expected_version=1,
            now=utcnow(),
            settings=settings,
            request_id="dog015-prep",
            ip=None,
        )
        db.commit()
    finally:
        db.close()


def _token_row(db, assignment_uuid):
    return db.execute(
        select(ApiToken).where(ApiToken.assignment_id == assignment_uuid)
    ).scalar_one()


def _harness_step(db, step, principal, assignment_id, settings, now, *, criteria=False):
    if step == "claim":
        return harness.claim_assignment(
            db,
            principal=principal,
            assignment_id=assignment_id,
            expected_version=1,
            now=now,
            settings=settings,
            request_id="dog015-h2",
            ip=None,
        )
    if step == "renew":
        return harness.renew_assignment(
            db,
            principal=principal,
            assignment_id=assignment_id,
            expected_version=2,
            now=now,
            settings=settings,
            request_id="dog015-h2",
            ip=None,
        )
    if step == "submit":
        return harness.submit_assignment(
            db,
            principal=principal,
            assignment_id=assignment_id,
            body=SimpleNamespace(
                version=2,
                head_sha="a" * 40,
                branch="main",
                summary=None,
                criteria=[SimpleNamespace(key="docs", status="passed")] if criteria else [],
                evidence=[],
            ),
            now=now,
            settings=settings,
            request_id="dog015-h2",
            ip=None,
        )
    raise AssertionError(step)


def _lifecycle_in_session(session_factory, kind, participant_id, owner_id, hold_event=None):
    """archive_participant / disable inside an uncommitted session."""

    def lifecycle(db):
        if kind == "archive":
            row = db.get(Participant, participant_id)
            participants.archive_participant(
                db,
                participant=row,
                actor_id=owner_id,
                now=utcnow(),
                request_id="dog015-h2",
                ip=None,
            )
        else:
            colleague = db.execute(
                select(Colleague)
                .where(Colleague.participant_id == participant_id)
                .with_for_update()
            ).scalar_one()
            colleague_lifecycle.disable(db, colleague, now=utcnow())
        return kind

    return _run_in_session(session_factory, lifecycle, hold_event=hold_event)


# ------------------------------------------------------------------- H1


def test_start_with_implicit_coder_rejects_stale_task_version(
    client, session_factory, engine
):
    """H1: a second session commits a task update between the pre-read and
    the locked read; start must report ``stale_version`` and create nothing."""

    csrf, owner_id = _bootstrap(client)
    colleague = _create_colleague(client, csrf, handle="h1exec")
    project = _create_project(client, csrf, slug="h1p")
    _add_member(
        client, csrf, project_id=project["id"], participant_id=colleague["participant_id"]
    )
    task = _create_task(client, csrf, project_id=project["id"])
    _command(client, csrf, task["id"], "plan", 1)
    # create=1, plan=2, team change=3.
    _set_team(client, csrf, task["id"], 2, colleague["participant_id"], owner_id)
    task_id = uuid.UUID(task["id"])

    # Hold the task row: the starter's plain pre-read observes version 3,
    # then start blocks on the row lock while the bump commits.
    blocker = session_factory()
    try:
        blocker.execute(
            text("SELECT id FROM task WHERE id = :t FOR UPDATE"), {"t": task_id}
        )

        def start_in_own_session(db):
            actor = db.get(Participant, uuid.UUID(owner_id))
            return tasks.run_command(
                db,
                actor=actor,
                task_id=task_id,
                command="start",
                expected_version=3,
                assignee_participant_id=None,
                reason=None,
                now=utcnow(),
                request_id="dog015-h1",
                ip=None,
            )

        thread, box = _run_in_session(session_factory, start_in_own_session)
        pid = _wait_pid(box)
        assert _wait_blocked(engine, pid), "start must block on the task row lock"
        # The concurrent writer commits a newer version while start waits.
        blocker.execute(
            text("UPDATE task SET title = title || ' v4', version = 4 WHERE id = :t"),
            {"t": task_id},
        )
        blocker.commit()
        thread.join(timeout=60)
        assert not thread.is_alive(), "start must finish after the bump commits"
        assert "error" in box, box.get("result")
        error = box["error"]
        assert isinstance(error, DomainError)
        assert error.status_code == 409
        assert error.reason_code == "stale_version"
    finally:
        blocker.close()

    # No assignment was written from the stale snapshot.
    assert _assignment_row(client.app, task["id"]) is None
    row = _query(
        client.app, "SELECT version, state FROM task WHERE id = :t", {"t": task["id"]}
    )[0]
    assert int(row[0]) == 4
    assert row[1] == "planned"


def test_start_with_implicit_coder_succeeds_without_race(client, session_factory):
    """Guard: the H1 fix must not break the uncontended implicit start."""

    csrf, owner_id = _bootstrap(client)
    colleague = _create_colleague(client, csrf, handle="h1ok")
    project = _create_project(client, csrf, slug="h1okp")
    _add_member(
        client, csrf, project_id=project["id"], participant_id=colleague["participant_id"]
    )
    task = _create_task(client, csrf, project_id=project["id"])
    _command(client, csrf, task["id"], "plan", 1)
    _set_team(client, csrf, task["id"], 2, colleague["participant_id"], owner_id)

    def start_in_own_session(db):
        actor = db.get(Participant, uuid.UUID(owner_id))
        return tasks.run_command(
            db,
            actor=actor,
            task_id=uuid.UUID(task["id"]),
            command="start",
            expected_version=3,
            assignee_participant_id=None,
            reason=None,
            now=utcnow(),
            request_id="dog015-h1-ok",
            ip=None,
        )

    thread, box = _run_in_session(session_factory, start_in_own_session)
    thread.join(timeout=20)
    assert not thread.is_alive()
    assert "error" not in box, box.get("error")
    row = _assignment_row(client.app, task["id"])
    assert row is not None
    assert row[3] is None


# ------------------------------------------------- H2 lifecycle vs L1 steps


@pytest.mark.parametrize("lifecycle_kind", ["archive", "disable"])
@pytest.mark.parametrize("step", ["claim", "renew", "submit"])
def test_lifecycle_vs_harness_step_both_orders(
    client, session_factory, engine, settings, lifecycle_kind, step
):
    """Archive/disable against claim/renew/submit in both orders: no
    deadlock, no 5xx; sequential completion or a domain refusal; no lease
    survives a disable and no work continues on a released assignment."""

    csrf, owner_id = _bootstrap(client)

    # --- order 1: the harness step holds the locks first -------------------
    colleague, project, task, spec, assignment_id, _raw = _started_chain(
        client, csrf, handle=f"{lifecycle_kind}{step}a"
    )
    participant_uuid = uuid.UUID(colleague["participant_id"])
    owner_uuid = uuid.UUID(owner_id)
    assignment_uuid = uuid.UUID(assignment_id)
    if step in ("renew", "submit"):
        _claim_committed(session_factory, settings, assignment_uuid)

    def step_first(db):
        token = _token_row(db, assignment_uuid)
        issuer = db.get(Participant, token.participant_id)
        return _harness_step(
            db, step, _principal(db, token, issuer), assignment_uuid, settings, utcnow()
        )

    gate_a = threading.Event()
    thread_a, box_a = _run_in_session(session_factory, step_first, hold_event=gate_a)
    pid_a = _wait_pid(box_a)
    assert _wait_held(box_a), box_a.get("error")
    # Deterministic order: wait until the step transaction verifiably holds
    # the task/assignment rows before the lifecycle session starts.
    assert _wait_relation_lock(engine, pid_a, "assignment"), (
        f"{step} never reached its critical section"
    )
    thread_b, box_b = _lifecycle_in_session(
        session_factory, lifecycle_kind, participant_uuid, owner_uuid
    )
    pid_b = _wait_pid(box_b)
    assert _wait_blocked(engine, pid_b), (
        f"{lifecycle_kind} must block while {step} holds the locks"
    )
    gate_a.set()
    thread_a.join(timeout=60)
    assert not thread_a.is_alive(), f"{step} deadlocked"
    assert "error" not in box_a, f"{step} failed unexpectedly: {box_a.get('error')}"
    thread_b.join(timeout=60)
    assert not thread_b.is_alive(), f"{lifecycle_kind} deadlocked after {step}"
    assert "error" not in box_b, f"{lifecycle_kind} failed: {box_b.get('error')}"

    row = _assignment_row(client.app, task["id"])
    if lifecycle_kind == "archive":
        assert row[3] is not None, "archive must release the assignment"
        revoked = _query(
            client.app,
            "SELECT revoked_at FROM api_token WHERE assignment_id = :a",
            {"a": assignment_id},
        )
        assert all(item[0] is not None for item in revoked)
        if step == "submit":
            assert (
                _query(
                    client.app,
                    "SELECT count(*) FROM submission WHERE task_id = :t",
                    {"t": task["id"]},
                )[0][0]
                == 1
            ), "archive keeps the submitted result"
    else:
        # disable keeps the assignment but drops the lease.
        assert row[3] is None
        assert row[2] is None and row[4] is None and row[5] is None

    # --- order 2: a fresh chain; the lifecycle commits first ---------------
    colleague2, project2, task2, spec2, assignment_id2, _raw2 = _started_chain(
        client, csrf, handle=f"{lifecycle_kind}{step}b"
    )
    assignment_uuid2 = uuid.UUID(assignment_id2)
    if step in ("renew", "submit"):
        _claim_committed(session_factory, settings, assignment_uuid2)

    gate_c = threading.Event()
    thread_c, box_c = _lifecycle_in_session(
        session_factory, lifecycle_kind, uuid.UUID(colleague2["participant_id"]),
        owner_uuid, hold_event=gate_c,
    )
    pid_c = _wait_pid(box_c)
    assert _wait_held(box_c), box_c.get("error")
    # The lifecycle session must be inside its critical section before the
    # step starts: archive holds the participant rows, disable the assignment.
    assert _wait_relation_lock(
        engine, pid_c, "participant" if lifecycle_kind == "archive" else "assignment"
    ), f"{lifecycle_kind} never reached its critical section"

    def step_second(db):
        token = _token_row(db, assignment_uuid2)
        issuer = db.get(Participant, token.participant_id)
        return _harness_step(
            db, step, _principal(db, token, issuer), assignment_uuid2, settings, utcnow()
        )

    thread_d, box_d = _run_in_session(session_factory, step_second)
    pid_d = _wait_pid(box_d)
    assert _wait_blocked(engine, pid_d), (
        f"{step} must block while {lifecycle_kind} holds the locks"
    )
    gate_c.set()
    thread_c.join(timeout=60)
    assert not thread_c.is_alive()
    assert "error" not in box_c, box_c.get("error")
    thread_d.join(timeout=60)
    assert not thread_d.is_alive(), f"{step} deadlocked against {lifecycle_kind}"
    assert "error" in box_d, f"{step} must be refused after {lifecycle_kind}"
    assert isinstance(box_d["error"], DomainError)
    assert box_d["error"].status_code in (403, 409)
    row2 = _assignment_row(client.app, task2["id"])
    if lifecycle_kind == "archive":
        assert row2[3] is not None
    else:
        assert row2[3] is None
        assert row2[2] is None and row2[4] is None and row2[5] is None


# ------------------------------------------------- H2 token issue vs archive


def test_token_issue_first_then_archive_revokes_token(client, session_factory, engine):
    """Token issuance wins the race: archive proceeds afterwards and revokes
    the fresh token (sequential completion, no deadlock, no 5xx)."""

    csrf, owner_id = _bootstrap(client)
    colleague, project, task, spec, assignment_id, _raw = _started_chain(
        client, csrf, handle="tokfirst"
    )
    assignment_uuid = uuid.UUID(assignment_id)

    def issue_in_own_session(db):
        project_row = db.get(Project, uuid.UUID(project["id"]))
        issuer = db.get(Participant, uuid.UUID(owner_id))
        _token, raw = harness.create_project_token(
            db,
            project=project_row,
            issuer=issuer,
            membership_role="owner",
            name="harness",
            scopes=HARNESS_SCOPES,
            assignment_id=assignment_uuid,
            expires_in_days=7,
            now=utcnow(),
            settings=client.app.state.settings,
            request_id="dog015-token-first",
            ip=None,
        )
        return raw

    gate_a = threading.Event()
    thread_a, box_a = _run_in_session(
        session_factory, issue_in_own_session, hold_event=gate_a
    )
    pid_a = _wait_pid(box_a)
    assert _wait_held(box_a), box_a.get("error")
    assert _wait_relation_lock(engine, pid_a, "colleague"), (
        "token issuance never reached its critical section"
    )
    thread_b, box_b = _lifecycle_in_session(
        session_factory,
        "archive",
        uuid.UUID(colleague["participant_id"]),
        uuid.UUID(owner_id),
    )
    pid_b = _wait_pid(box_b)
    assert _wait_blocked(engine, pid_b), "archive must block while the token is issued"
    gate_a.set()
    thread_a.join(timeout=60)
    assert not thread_a.is_alive()
    assert "error" not in box_a, box_a.get("error")
    thread_b.join(timeout=60)
    assert not thread_b.is_alive()
    assert "error" not in box_b, box_b.get("error")

    revoked = _query(
        client.app,
        "SELECT revoked_at FROM api_token WHERE assignment_id = :a",
        {"a": assignment_id},
    )
    assert len(revoked) == 2
    assert all(item[0] is not None for item in revoked), "archive must revoke both tokens"
    assert _assignment_row(client.app, task["id"])[3] is not None


def test_archive_first_then_token_issue_is_refused(client, session_factory, engine):
    """Reverse order: archive holds the locks first; the token issuance
    blocks and is refused once the archive commits."""

    csrf, owner_id = _bootstrap(client)
    colleague, project, task, spec, assignment_id, _raw = _started_chain(
        client, csrf, handle="toksecond"
    )
    assignment_uuid = uuid.UUID(assignment_id)

    gate_b = threading.Event()
    thread_b, box_b = _lifecycle_in_session(
        session_factory,
        "archive",
        uuid.UUID(colleague["participant_id"]),
        uuid.UUID(owner_id),
        hold_event=gate_b,
    )
    pid_b = _wait_pid(box_b)
    assert _wait_held(box_b), box_b.get("error")
    assert _wait_relation_lock(engine, pid_b, "colleague"), (
        "archive never reached its critical section"
    )

    def issue_in_own_session(db):
        project_row = db.get(Project, uuid.UUID(project["id"]))
        issuer = db.get(Participant, uuid.UUID(owner_id))
        return harness.create_project_token(
            db,
            project=project_row,
            issuer=issuer,
            membership_role="owner",
            name="harness",
            scopes=HARNESS_SCOPES,
            assignment_id=assignment_uuid,
            expires_in_days=7,
            now=utcnow(),
            settings=client.app.state.settings,
            request_id="dog015-token-second",
            ip=None,
        )

    thread_a, box_a = _run_in_session(session_factory, issue_in_own_session)
    pid_a = _wait_pid(box_a)
    assert _wait_blocked(engine, pid_a), "token issuance must block on the archive"
    gate_b.set()
    thread_b.join(timeout=60)
    assert not thread_b.is_alive()
    assert "error" not in box_b, box_b.get("error")
    thread_a.join(timeout=60)
    assert not thread_a.is_alive()
    assert "error" in box_a, "token issuance must be refused after archive"
    assert isinstance(box_a["error"], DomainError)
    assert box_a["error"].status_code == 422
    # The released assignment is reported first; the archived executor check
    # covers the case where the assignment survived.
    assert box_a["error"].reason_code in {
        "invalid_assignment",
        "external_colleague_required",
    }
    # only the original token exists; the refused issuance wrote nothing
    assert (
        _query(
            client.app,
            "SELECT count(*) FROM api_token WHERE assignment_id = :a",
            {"a": assignment_id},
        )[0][0]
        == 1
    )


# ------------------------------------------------------ H2 start vs archive


@pytest.mark.parametrize("operation", ["disable", "archive"])
def test_start_first_then_lifecycle(client, session_factory, engine, operation):
    """Start commits first. Only archive releases the new assignment."""

    csrf, owner_id = _bootstrap(client)
    colleague = _create_colleague(client, csrf, handle="startfirst")
    project = _create_project(client, csrf, slug="startfirstp")
    _add_member(
        client, csrf, project_id=project["id"], participant_id=colleague["participant_id"]
    )
    task = _create_task(client, csrf, project_id=project["id"])
    _command(client, csrf, task["id"], "plan", 1)

    def start_in_own_session(db):
        actor = db.get(Participant, uuid.UUID(owner_id))
        return tasks.run_command(
            db,
            actor=actor,
            task_id=uuid.UUID(task["id"]),
            command="start",
            expected_version=2,
            assignee_participant_id=uuid.UUID(colleague["participant_id"]),
            reason=None,
            now=utcnow(),
            request_id="dog015-start-first",
            ip=None,
        )

    gate_a = threading.Event()
    thread_a, box_a = _run_in_session(
        session_factory, start_in_own_session, hold_event=gate_a
    )
    pid_a = _wait_pid(box_a)
    assert _wait_held(box_a), box_a.get("error")
    assert _wait_relation_lock(engine, pid_a, "task"), (
        "start never reached its critical section"
    )
    thread_b, box_b = _lifecycle_in_session(
        session_factory,
        operation,
        uuid.UUID(colleague["participant_id"]),
        uuid.UUID(owner_id),
    )
    pid_b = _wait_pid(box_b)
    assert _wait_blocked(engine, pid_b), f"{operation} must block while start holds the card"
    gate_a.set()
    thread_a.join(timeout=60)
    assert not thread_a.is_alive()
    assert "error" not in box_a, box_a.get("error")
    thread_b.join(timeout=60)
    assert not thread_b.is_alive()
    assert "error" not in box_b, box_b.get("error")

    row = _assignment_row(client.app, task["id"])
    if operation == "disable":
        assert row is not None and all(field is None for field in row[2:])
        return
    assert row is not None and row[3] is not None, "archive must release the assignment"
    state = _query(
        client.app,
        "SELECT state, assignee_participant_id FROM task WHERE id = :t",
        {"t": task["id"]},
    )[0]
    assert state[0] == "planned"
    assert state[1] is None


def test_implicit_start_vs_archive_both_orders(client, session_factory, engine):
    """Implicit-coder start vs archive in both orders."""

    csrf, owner_id = _bootstrap(client)
    colleague = _create_colleague(client, csrf, handle="implarch")
    project = _create_project(client, csrf, slug="implarchp")
    _add_member(
        client, csrf, project_id=project["id"], participant_id=colleague["participant_id"]
    )
    task = _create_task(client, csrf, project_id=project["id"])
    _command(client, csrf, task["id"], "plan", 1)
    _set_team(client, csrf, task["id"], 2, colleague["participant_id"], owner_id)
    # The second task's team is set while the colleague is still active; the
    # archive happens later, between the two start orders.
    task2 = _create_task(client, csrf, project_id=project["id"])
    _command(client, csrf, task2["id"], "plan", 1)
    _set_team(client, csrf, task2["id"], 2, colleague["participant_id"], owner_id)

    def implicit_start(db, task_uuid):
        actor = db.get(Participant, uuid.UUID(owner_id))
        return tasks.run_command(
            db,
            actor=actor,
            task_id=task_uuid,
            command="start",
            expected_version=3,
            assignee_participant_id=None,
            reason=None,
            now=utcnow(),
            request_id="dog015-impl-start",
            ip=None,
        )

    # order 1: start first — archive follows and releases the assignment.
    gate_a = threading.Event()
    thread_a, box_a = _run_in_session(
        session_factory,
        lambda db: implicit_start(db, uuid.UUID(task["id"])),
        hold_event=gate_a,
    )
    pid_a = _wait_pid(box_a)
    assert _wait_held(box_a), box_a.get("error")
    assert _wait_relation_lock(engine, pid_a, "task"), (
        "start never reached its critical section"
    )
    thread_b, box_b = _lifecycle_in_session(
        session_factory,
        "archive",
        uuid.UUID(colleague["participant_id"]),
        uuid.UUID(owner_id),
    )
    pid_b = _wait_pid(box_b)
    assert _wait_blocked(engine, pid_b)
    gate_a.set()
    thread_a.join(timeout=60)
    assert "error" not in box_a, box_a.get("error")
    thread_b.join(timeout=60)
    assert "error" not in box_b, box_b.get("error")
    row = _assignment_row(client.app, task["id"])
    assert row is not None and row[3] is not None

    # order 2: an uncommitted lifecycle holds the card lock — the implicit
    # start blocks on it and is refused once the archive commits.
    gate_c = threading.Event()
    thread_c, box_c = _lifecycle_in_session(
        session_factory,
        "archive",
        uuid.UUID(colleague["participant_id"]),
        uuid.UUID(owner_id),
        hold_event=gate_c,
    )
    pid_c = _wait_pid(box_c)
    assert _wait_held(box_c), box_c.get("error")
    assert _wait_relation_lock(engine, pid_c, "colleague"), (
        "archive never reached its critical section"
    )

    thread_d, box_d = _run_in_session(
        session_factory, lambda db: implicit_start(db, uuid.UUID(task2["id"]))
    )
    pid_d = _wait_pid(box_d)
    assert _wait_blocked(engine, pid_d), "start must block on the archived card lock"
    gate_c.set()
    thread_c.join(timeout=60)
    assert not thread_c.is_alive()
    assert "error" not in box_c, box_c.get("error")
    thread_d.join(timeout=60)
    assert not thread_d.is_alive()
    assert "error" in box_d
    assert isinstance(box_d["error"], DomainError)
    # The archived coder is refused either by the executor guard
    # (invalid_assignee) or by the team snapshot (invalid_transition).
    assert box_d["error"].status_code in (409, 422)
    assert _assignment_row(client.app, task2["id"]) is None


# -------------------------------------------------- H2 lead start vs archive


def _prepare_lead(client: TestClient, csrf: str, handle: str):
    """Lead colleague + assignee colleague + planned task, lead provisioned."""

    lead_colleague = _create_colleague(client, csrf, handle=handle)
    assignee = _create_colleague(client, csrf, handle=f"{handle}do")
    project = _create_project(client, csrf, slug=f"{handle}leadp")
    _add_member(
        client,
        csrf,
        project_id=project["id"],
        participant_id=lead_colleague["participant_id"],
    )
    _add_member(
        client,
        csrf,
        project_id=project["id"],
        participant_id=assignee["participant_id"],
    )
    response = client.put(
        f"/api/v1/projects/{project['id']}/lead",
        json={
            "previous": project.get("lead_id"),
            "candidate": lead_colleague["participant_id"],
            "version": project.get("lead_version", 0),
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 200, response.text
    project = client.get(f"/api/v1/projects/{project['id']}").json()["project"]
    task = _create_task(client, csrf, project_id=project["id"])
    _command(client, csrf, task["id"], "plan", 1)
    return lead_colleague, assignee, project, task


def test_lead_start_vs_archive_both_orders(client, session_factory, engine):
    """Project-lead start against archive of the assignee in both orders."""

    csrf, owner_id = _bootstrap(client)
    lead_colleague, assignee, project, task = _prepare_lead(client, csrf, handle="leadarch")
    lead_version = project["lead_version"]
    owner_uuid = uuid.UUID(owner_id)
    assignee_uuid = uuid.UUID(assignee["participant_id"])

    def lead_start(db):
        actor = db.get(Participant, uuid.UUID(lead_colleague["participant_id"]))
        return project_lead.direct(
            db,
            actor,
            SimpleNamespace(
                project_id=uuid.UUID(project["id"]),
                task_id=uuid.UUID(task["id"]),
                action="start",
                assignee_id=assignee_uuid,
                version=2,
            ),
            lead_version,
            utcnow(),
            "dog015-lead-start",
            None,
        )

    # order 1: lead start first — archive follows and releases the assignment.
    gate_a = threading.Event()
    thread_a, box_a = _run_in_session(session_factory, lead_start, hold_event=gate_a)
    pid_a = _wait_pid(box_a)
    assert _wait_held(box_a), box_a.get("error")
    assert _wait_relation_lock(engine, pid_a, "task"), (
        "lead start never reached its critical section"
    )
    thread_b, box_b = _lifecycle_in_session(
        session_factory, "archive", assignee_uuid, owner_uuid
    )
    pid_b = _wait_pid(box_b)
    assert _wait_blocked(engine, pid_b), "archive must block during lead start"
    gate_a.set()
    thread_a.join(timeout=60)
    assert not thread_a.is_alive()
    assert "error" not in box_a, box_a.get("error")
    thread_b.join(timeout=60)
    assert not thread_b.is_alive()
    assert "error" not in box_b, box_b.get("error")
    row = _assignment_row(client.app, task["id"])
    assert row is not None and row[3] is not None, "archive must release the assignment"

    # order 2: archive holds the locks first — lead start blocks and is then
    # refused for the archived assignee.
    gate_c = threading.Event()
    thread_c, box_c = _lifecycle_in_session(
        session_factory, "archive", assignee_uuid, owner_uuid, hold_event=gate_c
    )
    pid_c = _wait_pid(box_c)
    assert _wait_held(box_c), box_c.get("error")
    assert _wait_relation_lock(engine, pid_c, "participant"), (
        "archive never reached its critical section"
    )

    thread_d, box_d = _run_in_session(session_factory, lead_start)
    pid_d = _wait_pid(box_d)
    assert _wait_blocked(engine, pid_d), "lead start must block on the archived card"
    gate_c.set()
    thread_c.join(timeout=60)
    assert not thread_c.is_alive()
    assert "error" not in box_c, box_c.get("error")
    thread_d.join(timeout=60)
    assert not thread_d.is_alive()
    assert "error" in box_d, "lead start must be refused for an archived assignee"
    assert isinstance(box_d["error"], DomainError)
    assert box_d["error"].status_code in (403, 409, 422)
    rows = _query(
        client.app,
        "SELECT released_at FROM assignment WHERE task_id = :t",
        {"t": task["id"]},
    )
    assert len(rows) == 1 and rows[0][0] is not None


# --------------------------------------------------------------------- H4


def test_repair_takes_registry_before_row_locks(client, session_factory, engine):
    """H4: repair must acquire the mention-registry advisory lock before any
    colleague row lock. While it waits for the registry (held by a
    PATCH-like transaction) it must hold NO colleague row lock — the row
    stays lockable with NOWAIT, which the old row-first order violated."""

    csrf, owner_id = _bootstrap(client)
    colleague = _create_colleague(client, csrf, handle="orphan")
    _exec(
        engine,
        "UPDATE colleague SET participant_id = NULL WHERE id = :c",
        {"c": colleague["id"]},
    )
    _exec(
        engine,
        "DELETE FROM participant WHERE id = :p",
        {"p": colleague["participant_id"]},
    )

    # Session P emulates PATCH: it holds the registry and will later want the
    # colleague row (registry -> row, like PATCH/PUT do).
    patcher = session_factory()
    rower = session_factory()
    try:
        patcher.execute(
            text("select pg_advisory_xact_lock(hashtext('mention-registry'))")
        )

        box: dict = {}

        def repair_in_request():
            box["result"] = client.post(
                "/api/v1/colleagues/participants/repair",
                headers={"X-CSRF-Token": csrf},
            )

        thread = threading.Thread(target=repair_in_request, daemon=True)
        thread.start()
        deadline = time.monotonic() + 15
        blocked = False
        while time.monotonic() < deadline and not blocked:
            rows = _exec_query(
                engine,
                "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() "
                "AND wait_event_type = 'Lock' AND wait_event = 'advisory'",
            )
            blocked = bool(rows)
            time.sleep(0.05)
        assert blocked, "repair must wait for the mention-registry advisory lock"
        # Discriminator: with the fixed order the waiting repair holds no
        # colleague row lock, so a NOWAIT row acquisition still succeeds.
        rower.execute(
            text(
                "SELECT id FROM colleague WHERE id = :c FOR UPDATE NOWAIT"
            ),
            {"c": colleague["id"]},
        )
        rower.rollback()
        # Registry released: the repair can proceed now.
        patcher.commit()
        thread.join(timeout=60)
        assert not thread.is_alive()
        response = box.get("result")
        assert response is not None and response.status_code == 200, response
        assert colleague["id"] in response.json()["linked"]
    finally:
        patcher.close()
        rower.close()


def test_repair_and_patch_rename_do_not_deadlock(client, session_factory, engine):
    """H4: concurrent repair and PATCH rename of the same card complete
    sequentially in both acquisition orders; exactly one participant exists
    and its handle follows the card handle."""

    csrf, owner_id = _bootstrap(client)
    colleague = _create_colleague(client, csrf, handle="racer")
    _exec(
        engine,
        "UPDATE colleague SET participant_id = NULL WHERE id = :c",
        {"c": colleague["id"]},
    )
    _exec(
        engine,
        "DELETE FROM participant WHERE id = :p",
        {"p": colleague["participant_id"]},
    )

    barrier = threading.Barrier(2)
    results: dict = {}

    def do_repair():
        try:
            barrier.wait(timeout=10)
            response = client.post(
                "/api/v1/colleagues/participants/repair",
                headers={"X-CSRF-Token": csrf},
            )
            results["repair"] = response.status_code
        except BaseException as exc:  # noqa: BLE001
            results["repair_error"] = exc

    def do_patch():
        try:
            barrier.wait(timeout=10)
            response = client.patch(
                f"/api/v1/colleagues/{colleague['id']}",
                json={"handle": "racer2"},
                headers={"X-CSRF-Token": csrf},
            )
            results["patch"] = response.status_code
        except BaseException as exc:  # noqa: BLE001
            results["patch_error"] = exc

    for attempt in range(2):
        results.clear()
        one = threading.Thread(target=do_repair, daemon=True)
        two = threading.Thread(target=do_patch, daemon=True)
        one.start()
        two.start()
        one.join(timeout=60)
        two.join(timeout=60)
        assert not one.is_alive() and not two.is_alive(), "repair vs PATCH deadlock"
        assert "repair_error" not in results, results.get("repair_error")
        assert "patch_error" not in results, results.get("patch_error")
        assert results.get("repair") == 200 and results.get("patch") == 200

    final = _query(
        client.app,
        "SELECT c.handle, count(DISTINCT p.id) FROM colleague c "
        "LEFT JOIN participant p ON p.id = c.participant_id "
        "WHERE c.id = :c GROUP BY c.handle",
        {"c": colleague["id"]},
    )[0]
    assert final[1] == 1, "exactly one participant for the card"
    handles = _query(
        client.app,
        "SELECT handle FROM participant WHERE id = "
        "(SELECT participant_id FROM colleague WHERE id = :c)",
        {"c": colleague["id"]},
    )
    assert len(handles) == 1
    # The identity is either renamed together with the card (racer2) or
    # created after the rename with the derived technical handle (ai_racer2)
    # — both keep one stable UUID for the card.
    assert handles[0][0] in (final[0], f"ai_{final[0]}")
    # No orphan technical participant was left behind by the race.
    strays = _query(
        client.app,
        "SELECT count(*) FROM participant WHERE handle LIKE 'ai\\_%' ESCAPE '\\' "
        "AND id <> (SELECT participant_id FROM colleague WHERE id = :c) "
        "AND handle IN ('ai_racer', 'ai_racer2')",
        {"c": colleague["id"]},
    )[0][0]
    assert int(strays) == 0, "the race must not create a second technical identity"


@pytest.mark.parametrize("occupied", [False, True])
def test_lazy_identity_waits_for_rename(client, session_factory, engine, occupied):
    """A worker already holds a stale card as PUT identity creates its link."""
    from sqlalchemy import event
    from sqlalchemy.orm import Session
    from app.services.colleague_runtime import ensure_colleague_participant

    csrf, _ = _bootstrap(client)
    card = _create_colleague(client, csrf, handle="fox")
    cid = uuid.UUID(card["id"])
    _exec(engine, "UPDATE colleague SET participant_id=NULL WHERE id=:c", {"c": cid})
    if not occupied:
        _exec(engine, "DELETE FROM participant WHERE id=:p", {"p": card["participant_id"]})
    before = _query(client.app, "SELECT count(*) FROM participant")[0][0]
    start, ready = threading.Event(), threading.Event()

    def worker(db):
        obj = db.get(Colleague, cid)
        ready.set()
        assert start.wait(60)
        return ensure_colleague_participant(db, obj).id

    thread, box = _run_in_session(session_factory, worker)
    assert ready.wait(30)

    def before_commit(session):
        if not start.is_set() and any(
            isinstance(obj, Colleague) and obj.id == cid and obj.handle == "newfox"
            for obj in session.identity_map.values()
        ):
            start.set()
            assert _wait_blocked(engine, box["pid"])

    event.listen(Session, "before_commit", before_commit)
    try:
        response = client.put(
            f"/api/v1/colleagues/{cid}/identity",
            json={"previous": "fox", "handle": "newfox", "name": "New Fox"},
            headers={"X-CSRF-Token": csrf},
        )
        assert response.status_code == 200, response.text
        assert start.is_set()
    finally:
        event.remove(Session, "before_commit", before_commit)
        start.set()
        thread.join(60)
    assert not thread.is_alive() and "error" not in box, box
    assert _query(client.app, "SELECT count(*) FROM participant")[0][0] == before + 1
    assert _query(
        client.app, "SELECT participant_id FROM colleague WHERE id=:c", {"c": cid}
    )[0][0] == box["result"]
    assert str(box["result"]) == response.json()["colleague"]["participant_id"]


def _submitted_for_review(client, session_factory, settings):
    csrf, _ = _bootstrap(client)
    card, _, task, _, aid, raw = _started_chain(client, csrf, "reviewer", criteria=True)
    aid = uuid.UUID(aid)
    _claim_committed(session_factory, settings, aid)
    with session_factory() as db:
        token = _token_row(db, aid)
        principal = _principal(db, token, db.get(Participant, token.participant_id))
        submission, assignment, _ = _harness_step(
            db, "submit", principal, aid, settings, utcnow(), criteria=True
        )
        result = card, task, aid, raw, submission.id, assignment.version
        db.commit()
        return result


def test_review_checks_executor_stop(client, session_factory, settings, engine):
    card, task, aid, raw, sid, version = _submitted_for_review(client, session_factory, settings)
    _exec(engine, "UPDATE participant SET stopped=true WHERE id=:p", {"p": card["participant_id"]})
    response = client.post(
        f"/api/v1/harness/submissions/{sid}/review",
        json={"version": version},
        headers={"Authorization": f"Bearer {raw}", "Idempotency-Key": uuid.uuid4().hex},
    )
    assert response.status_code == 409, response.text
    assert response.json()["reason_code"] == "stopped_participant"
    assert _assignment_row(client.app, task["id"])[1] == version
    assert _query(client.app, "SELECT state FROM task WHERE id=:t", {"t": task["id"]})[0][0] == "in_progress"


def test_review_waiting_for_renew_rejects_old_version(client, session_factory, settings, engine):
    _, task, aid, _, sid, version = _submitted_for_review(client, session_factory, settings)

    def review(db):
        token = _token_row(db, aid)
        return harness.request_review(
            db, principal=_principal(db, token, db.get(Participant, token.participant_id)),
            submission_id=sid, expected_version=version, now=utcnow(), settings=settings,
        )

    with session_factory() as writer:
        writer.execute(text("SELECT id FROM task WHERE id=:t FOR UPDATE"), {"t": task["id"]})
        thread, box = _run_in_session(session_factory, review)
        assert _wait_blocked(engine, _wait_pid(box)), box
        token = _token_row(writer, aid)
        harness.renew_assignment(
            writer, principal=_principal(writer, token, writer.get(Participant, token.participant_id)),
            assignment_id=aid, expected_version=version, now=utcnow(), settings=settings,
            request_id="renew", ip=None,
        )
        writer.commit()
    thread.join(60)
    assert not thread.is_alive()
    assert isinstance(box.get("error"), DomainError), box
    assert box["error"].reason_code == "stale_version"
    assert _assignment_row(client.app, task["id"])[1] == version + 1
    assert _query(client.app, "SELECT state FROM task WHERE id=:t", {"t": task["id"]})[0][0] == "in_progress"


@pytest.mark.parametrize("action", ["disable", "archive", "participant_archive", "kind"])
def test_lead_transfer_blocks_late_lifecycle(client, session_factory, engine, action):
    """Transfer is uncommitted when the competing request checks project roles."""
    from concurrent.futures import ThreadPoolExecutor

    csrf, _ = _bootstrap(client)
    card = _create_colleague(client, csrf, handle="futurelead")
    project = _create_project(client, csrf, slug="leadguard")
    pid = uuid.UUID(card["participant_id"])
    _add_member(client, csrf, project_id=project["id"], participant_id=str(pid))
    headers = {"X-CSRF-Token": csrf}
    url = f"/api/v1/colleagues/{card['id']}"

    def change():
        if action == "kind":
            return client.patch(url, json={"kind": "internal"}, headers=headers)
        if action == "participant_archive":
            return client.post(f"/api/v1/participants/{pid}/archive", headers=headers)
        return client.post(f"{url}/{action}", headers=headers)

    with ThreadPoolExecutor(max_workers=1) as pool, session_factory() as db:
        row = project_lead.lock_project(db, uuid.UUID(project["id"]))
        row.lead_id = project_lead.eligible(db, row.id, pid).id
        row.lead_version += 1
        db.flush()
        blocker = db.scalar(text("SELECT pg_backend_pid()"))
        future = pool.submit(change)
        deadline = time.monotonic() + 30
        while not _exec_query(
            engine, "SELECT 1 FROM pg_stat_activity WHERE :pid=ANY(pg_blocking_pids(pid))",
            {"pid": blocker},
        ):
            assert not future.done() and time.monotonic() < deadline
            time.sleep(0.02)
        db.commit()
        response = future.result(timeout=60)
    assert response.status_code == 409, response.text
    assert response.json()["reason_code"] == "transfer_lead_first"
    assert _query(client.app, "SELECT status FROM colleague WHERE id=:c", {"c": card["id"]})[0][0] == "active"
