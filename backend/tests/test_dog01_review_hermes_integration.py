"""DOG-01 review fixes implemented by Hermes/DeepSeek (review items #3, #4, #5
and the concurrency/idempotency findings).

Covers:
* #4 — one public mention namespace for colleagues, participants and
  reserved mentions under a common registry advisory lock (all creation
  orders + availability + technical handle generation).
* #3 — ``start`` is serialized with disable/archive through the colleague
  row lock: an assignment INSERT can no longer be written after the status
  change (verified with two real PostgreSQL connections).
* #5 — archived pair consistency: migration 0034 reconciles non-empty 0033
  data (archived participant + active colleague, tokens/sessions of archived
  participants) without touching revisions; an archived colleague repaired
  from legacy state gets an archived participant; the harness executor check
  refuses an archived participant even if the colleague row was not synced.
* Archive paths share one lock order (Colleague -> Participant -> Task ->
  Assignment) and do not deadlock when both run concurrently; token issuance
  is serialized with archive and refused once the colleague is archived.
* Idempotent replay refuses a stored success after disable/archive and marks
  it stale after the assignment version was bumped.

Requires a real PostgreSQL (``APPTREK_IT=1``).
"""

import pathlib
import threading
import time
import uuid

import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select, text
from sqlalchemy.orm import sessionmaker

from app.config import Settings
from app.core.errors import DomainError
from app.main import create_app
from app.models.auth import ApiToken
from app.models.gateway import Colleague
from app.models.participant import Participant
from app.models.project import Project
from app.models.task import Task
from app.services import colleague_lifecycle, harness, participants, tasks
from app.services.auth import utcnow

BACKEND_DIR = pathlib.Path(__file__).resolve().parents[1]

pytestmark = pytest.mark.integration

OWNER_EMAIL = "owner@example.com"
OWNER_PASSWORD = "correct horse battery staple"
OWNER_HANDLE = "owner"

MEMBER_EMAIL = "member@example.com"
MEMBER_PASSWORD = "another long password"
MEMBER_HANDLE = "member"

FAKE_BASE_URL = "http://127.0.0.1:9999/v1"
MODEL = "qwen4-35b-a3b"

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
        app_secret_key="unit-test-secret-key-for-dog01-review-hermes",
        session_cookie_secure=False,
        trust_forwarded_for=True,
        argon2_time_cost=2,
        argon2_memory_cost=16384,
        argon2_parallelism=2,
        gateway_egress_allowlist="127.0.0.1:9999",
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


def _create_participant(
    client: TestClient,
    csrf: str,
    *,
    handle: str = MEMBER_HANDLE,
    email: str = MEMBER_EMAIL,
    password: str = MEMBER_PASSWORD,
):
    return client.post(
        "/api/v1/participants",
        json={
            "handle": handle,
            "display_name": handle.title(),
            "email": email,
            "password": password,
        },
        headers={"X-CSRF-Token": csrf},
    )


def _create_provider(client: TestClient, csrf: str) -> dict:
    response = client.post(
        "/api/v1/model-providers",
        json={"name": "Local", "base_url": FAKE_BASE_URL},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["provider"]


def _create_config(client: TestClient, csrf: str, provider_id: str) -> dict:
    response = client.post(
        "/api/v1/model-configs",
        json={
            "provider_id": provider_id,
            "model_id": MODEL,
            "display_name": MODEL,
            "cost_input_per_1k": 0.0,
            "cost_output_per_1k": 0.0,
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["config"]


def _colleague_create(
    client: TestClient,
    csrf: str,
    *,
    kind: str = "external",
    config_id: str | None = None,
    persona: str | None = None,
    handle: str = "worker",
    role: str = "developer",
    name: str | None = None,
):
    body: dict = {
        "name": name or handle.title(),
        "handle": handle,
        "role": role,
        "kind": kind,
    }
    if persona is not None:
        body["persona_text"] = persona
    if config_id is not None:
        body["model_config_id"] = config_id
    return client.post(
        "/api/v1/colleagues", json=body, headers={"X-CSRF-Token": csrf}
    )


def _create_colleague(client: TestClient, csrf: str, **kwargs) -> dict:
    response = _colleague_create(client, csrf, **kwargs)
    assert response.status_code == 201, response.text
    return response.json()["colleague"]


def _lifecycle(client: TestClient, csrf: str, colleague_id: str, action: str):
    return client.post(
        f"/api/v1/colleagues/{colleague_id}/{action}",
        headers={"X-CSRF-Token": csrf},
    )


def _create_project(client: TestClient, csrf: str, slug: str = "alpha") -> dict:
    response = client.post(
        "/api/v1/projects",
        json={"slug": slug, "name": slug.title()},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["project"]


def _add_member(client: TestClient, csrf: str, *, project_id: str, participant_id: str):
    return client.post(
        f"/api/v1/projects/{project_id}/members",
        json={"participant_id": participant_id, "role": "member"},
        headers={"X-CSRF-Token": csrf},
    )


def _create_task(client: TestClient, csrf: str, *, project_id: str) -> dict:
    response = client.post(
        f"/api/v1/projects/{project_id}/tasks",
        json={"title": "Task", "risk": "low", "autonomy": "a1", "formality": "l1"},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["task"]


def _command(client: TestClient, csrf: str, task_id: str, name: str, version: int, **extra):
    return client.post(
        f"/api/v1/tasks/{task_id}/commands",
        json={"command": name, "expected_version": version, **extra},
        headers={"X-CSRF-Token": csrf},
    )


def _spec(client: TestClient, csrf: str, task_id: str, expected_version: int):
    return client.post(
        f"/api/v1/tasks/{task_id}/spec-revisions",
        json={
            "body": "harness spec",
            "expected_version": expected_version,
            "criteria": DEFAULT_CRITERIA,
        },
        headers={"X-CSRF-Token": csrf},
    )


def _issue_token(
    client: TestClient,
    csrf: str,
    *,
    project_id: str,
    assignment_id: str | None = None,
):
    return client.post(
        f"/api/v1/projects/{project_id}/tokens",
        json={
            "name": "harness",
            "scopes": HARNESS_SCOPES,
            "assignment_id": assignment_id,
            "expires_in_days": 7,
        },
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": uuid.uuid4().hex},
    )


def _assignment_row(app, task_id: str):
    rows = _query(
        app,
        "SELECT id, version, claim_token_id, released_at FROM assignment "
        "WHERE task_id = :t ORDER BY assigned_at DESC",
        {"t": task_id},
    )
    return rows[0] if rows else None


def _query(app, sql: str, params: dict | None = None):
    engine = create_engine(app.state.settings.database_url)
    try:
        with engine.begin() as connection:
            return [tuple(row) for row in connection.execute(text(sql), params or {}).all()]
    finally:
        engine.dispose()


def _exec(engine, sql: str, params: dict | None = None) -> None:
    with engine.begin() as connection:
        connection.execute(text(sql), params or {})


def _started_task(client: TestClient, csrf: str, *, handle: str = "worker", slug: str | None = None):
    """External colleague + project membership + started task (no spec yet)."""

    colleague = _create_colleague(client, csrf, kind="external", handle=handle)
    project = _create_project(client, csrf, slug=slug or f"{handle}-p")
    assert _add_member(
        client, csrf, project_id=project["id"], participant_id=colleague["participant_id"]
    ).status_code == 201
    task = _create_task(client, csrf, project_id=project["id"])
    assert _command(client, csrf, task["id"], "plan", 1).status_code == 200
    return colleague, project, task


def _start_task(client: TestClient, csrf: str, task_id: str, participant_id: str):
    assert _command(
        client, csrf, task_id, "start", 2, assignee_participant_id=participant_id
    ).status_code == 200
    return _assignment_row(client.app, task_id)


def _run_in_thread(fn):
    box: dict = {}

    def target():
        try:
            box["result"] = fn()
        except BaseException as exc:  # noqa: BLE001 - forwarded to the test
            box["error"] = exc

    thread = threading.Thread(target=target, daemon=True)
    thread.start()
    return thread, box


# ------------------------------------------------------ #4 handle namespace


def test_handle_namespace_is_shared_by_colleagues_and_participants(client):
    csrf, _ = _bootstrap(client)

    # Colleague public handle blocks a human with the same handle (and back).
    first = _create_colleague(client, csrf, kind="external", handle="gamma")
    clash = _create_participant(
        client, csrf, handle="gamma", email="gamma@example.com", password="gamma long password"
    )
    assert clash.status_code == 409, clash.text
    assert clash.json()["reason_code"] == "handle_taken"
    # Reverse order: human first, then a colleague with the same handle.
    human = _create_participant(
        client, csrf, handle="delta", email="delta@example.com", password="delta long password"
    )
    assert human.status_code == 201, human.text
    reverse = _colleague_create(client, csrf, kind="external", handle="delta")
    assert reverse.status_code == 409, reverse.text
    assert reverse.json()["reason_code"] == "handle_taken"

    # Technical handle generation skips a colleague's public handle.
    _create_colleague(client, csrf, kind="external", handle="ai_fox")
    fox = _create_colleague(client, csrf, kind="external", handle="fox")
    fox_participant = _query(
        client.app,
        "SELECT handle FROM participant WHERE id = :p",
        {"p": fox["participant_id"]},
    )[0][0]
    assert fox_participant != "ai_fox"
    assert fox_participant.startswith("ai_fox")

    # A colleague public handle cannot take an existing technical handle.
    _create_colleague(client, csrf, kind="external", handle="yak")
    yak_participant = _query(
        client.app,
        "SELECT handle FROM participant WHERE id IN "
        "(SELECT participant_id FROM colleague WHERE handle = 'yak')",
    )[0][0]
    assert yak_participant == "ai_yak"
    conflict = _colleague_create(client, csrf, kind="external", handle="ai_yak")
    assert conflict.status_code == 409, conflict.text
    assert conflict.json()["reason_code"] == "handle_taken"

    # Availability probe reports the shared namespace too.
    availability = client.get("/api/v1/colleagues/handle-availability?handle=ai_yak")
    assert availability.status_code == 200, availability.text
    assert availability.json()["available"] is False

    # Auto-derived human handles avoid colleague names as well.
    db = sessionmaker(bind=create_engine(client.app.state.settings.database_url))()
    try:
        derived = participants.unique_handle(db, "fox@example.com")
    finally:
        db.close()
    assert derived != "fox"
    assert derived.startswith("fox-")


def test_human_creation_takes_registry_lock_and_double_checks(client, session_factory):
    csrf, _ = _bootstrap(client)
    _create_colleague(client, csrf, kind="external", handle="gamma")

    holder = session_factory()
    try:
        holder.execute(text("select pg_advisory_xact_lock(hashtext('mention-registry'))"))
        thread, box = _run_in_thread(
            lambda: _create_human_in_own_session(session_factory, "raced")
        )
        time.sleep(0.6)
        assert thread.is_alive(), "create_human must wait for the registry lock"
        holder.commit()
        thread.join(timeout=5)
        assert not thread.is_alive()
        assert "error" not in box, box.get("error")
        assert box["result"] == "raced"
    finally:
        holder.close()

    # Second creation of the same name is refused under the lock.
    db = session_factory()
    try:
        with pytest.raises(DomainError) as exc:
            participants.create_human(
                db,
                handle="raced",
                display_name="Raced",
                email="raced2@example.com",
                password_hash="x",
                now=utcnow(),
            )
        assert exc.value.status_code == 409
        assert exc.value.reason_code == "handle_taken"
        db.rollback()
        # Colleague handle is refused in the same central place.
        with pytest.raises(DomainError) as exc2:
            participants.create_human(
                db,
                handle="gamma",
                display_name="Gamma",
                email="gamma2@example.com",
                password_hash="x",
                now=utcnow(),
            )
        assert exc2.value.status_code == 409
        assert exc2.value.reason_code == "handle_taken"
    finally:
        db.close()


def _create_human_in_own_session(session_factory, handle: str) -> str:
    db = session_factory()
    try:
        participant, _account = participants.create_human(
            db,
            handle=handle,
            display_name=handle.title(),
            email=f"{handle}@example.com",
            password_hash="x",
            now=utcnow(),
        )
        db.commit()
        return participant.handle
    finally:
        db.close()


# ------------------------------------------- #3 start vs disable / archive


def test_start_waits_for_disable_and_reads_status_under_lock(client, session_factory):
    csrf, owner_id = _bootstrap(client)
    colleague, project, task = _started_task(client, csrf, handle="exec")
    participant_id = uuid.UUID(colleague["participant_id"])
    colleague_id = uuid.UUID(colleague["id"])
    task_id = uuid.UUID(task["id"])

    blocker = session_factory()
    try:
        locked = blocker.execute(
            select(Colleague).where(Colleague.id == colleague_id).with_for_update()
        ).scalar_one()
        changed = colleague_lifecycle.disable(blocker, locked, now=utcnow())
        assert changed is True
        blocker.flush()

        def start_in_own_session():
            db = session_factory()
            try:
                actor = db.get(Participant, uuid.UUID(owner_id))
                tasks.run_command(
                    db,
                    actor=actor,
                    task_id=task_id,
                    command="start",
                    expected_version=2,
                    assignee_participant_id=participant_id,
                    reason=None,
                    now=utcnow(),
                    request_id="dog01-concurrency",
                    ip=None,
                )
                db.commit()
            finally:
                db.close()

        thread, box = _run_in_thread(start_in_own_session)
        time.sleep(0.8)
        assert thread.is_alive(), "start must block on the colleague row lock"
        # Nothing was written while disable is still uncommitted.
        assert _assignment_row(client.app, task["id"]) is None
        blocker.commit()
        thread.join(timeout=10)
        assert not thread.is_alive()
        assert "error" in box, "start must fail after the colleague is disabled"
        assert isinstance(box["error"], DomainError)
        assert box["error"].status_code == 422
        assert box["error"].reason_code == "invalid_assignee"
    finally:
        blocker.close()

    assert _assignment_row(client.app, task["id"]) is None
    row = _query(
        client.app,
        "SELECT state, version FROM task WHERE id = :t",
        {"t": task["id"]},
    )[0]
    assert row[0] == "planned"
    assert int(row[1]) == 2


def test_start_waits_for_archive_without_prior_assignments(client, session_factory):
    csrf, owner_id = _bootstrap(client)
    colleague, project, task = _started_task(client, csrf, handle="arch")
    participant_id = uuid.UUID(colleague["participant_id"])
    colleague_id = uuid.UUID(colleague["id"])
    task_id = uuid.UUID(task["id"])

    blocker = session_factory()
    try:
        locked = blocker.execute(
            select(Colleague).where(Colleague.id == colleague_id).with_for_update()
        ).scalar_one()
        colleague_lifecycle.archive(
            blocker,
            locked,
            actor_id=uuid.UUID(owner_id),
            now=utcnow(),
            request_id="dog01-archive-race",
            ip=None,
        )
        blocker.flush()

        def start_in_own_session():
            db = session_factory()
            try:
                actor = db.get(Participant, uuid.UUID(owner_id))
                tasks.run_command(
                    db,
                    actor=actor,
                    task_id=task_id,
                    command="start",
                    expected_version=2,
                    assignee_participant_id=participant_id,
                    reason=None,
                    now=utcnow(),
                    request_id="dog01-concurrency",
                    ip=None,
                )
                db.commit()
            finally:
                db.close()

        thread, box = _run_in_thread(start_in_own_session)
        time.sleep(0.8)
        assert thread.is_alive(), "start must block on the colleague row lock"
        assert _assignment_row(client.app, task["id"]) is None
        blocker.commit()
        thread.join(timeout=10)
        assert not thread.is_alive()
        assert "error" in box
        assert isinstance(box["error"], DomainError)
        assert box["error"].status_code == 422
        assert box["error"].reason_code == "invalid_assignee"
    finally:
        blocker.close()

    assert _assignment_row(client.app, task["id"]) is None
    state = _query(
        client.app,
        "SELECT c.status, p.archived_at, t.state FROM colleague c "
        "JOIN participant p ON p.id = c.participant_id "
        "JOIN task t ON t.id = :t WHERE c.id = :c",
        {"t": task["id"], "c": colleague["id"]},
    )[0]
    assert state[0] == "archived"
    assert state[1] is not None
    assert state[2] == "planned"


# --------------------------------------- concurrent archive pair lock order


def test_both_archive_entry_points_succeed_concurrently(client, session_factory):
    csrf, owner_id = _bootstrap(client)
    colleague, project, task = _started_task(client, csrf, handle="both")
    _start_task(client, csrf, task["id"], colleague["participant_id"])
    assert _spec(client, csrf, task["id"], 3).status_code == 201
    assignment_id = _assignment_row(client.app, task["id"])[0]
    issued = _issue_token(
        client, csrf, project_id=project["id"], assignment_id=str(assignment_id)
    )
    assert issued.status_code == 201, issued.text
    raw_token = issued.json()["raw_token"]
    claimed = client.post(
        f"/api/v1/harness/assignments/{assignment_id}/claim",
        json={"version": 1},
        headers={
            "Authorization": f"Bearer {raw_token}",
            "Idempotency-Key": uuid.uuid4().hex,
        },
    )
    assert claimed.status_code == 200, claimed.text

    for attempt in range(2):
        barrier = threading.Barrier(2)
        results: dict = {}

        def archive_via_colleague():
            db = session_factory()
            try:
                barrier.wait(timeout=5)
                row = db.get(Colleague, uuid.UUID(colleague["id"]))
                results["colleague"] = colleague_lifecycle.archive(
                    db,
                    row,
                    actor_id=uuid.UUID(owner_id),
                    now=utcnow(),
                    request_id=f"race-{attempt}",
                    ip=None,
                )
                db.commit()
            except BaseException as exc:  # noqa: BLE001
                results["colleague_error"] = exc
                db.rollback()
            finally:
                db.close()

        def archive_via_participant():
            db = session_factory()
            try:
                barrier.wait(timeout=5)
                row = db.get(Participant, uuid.UUID(colleague["participant_id"]))
                participants.archive_participant(
                    db,
                    participant=row,
                    actor_id=uuid.UUID(owner_id),
                    now=utcnow(),
                    request_id=f"race-{attempt}",
                    ip=None,
                )
                db.commit()
            except BaseException as exc:  # noqa: BLE001
                results["participant_error"] = exc
                db.rollback()
            finally:
                db.close()

        one = threading.Thread(target=archive_via_colleague, daemon=True)
        two = threading.Thread(target=archive_via_participant, daemon=True)
        one.start()
        two.start()
        one.join(timeout=20)
        two.join(timeout=20)
        assert not one.is_alive() and not two.is_alive(), "archive deadlock"
        assert "colleague_error" not in results, results.get("colleague_error")
        assert "participant_error" not in results, results.get("participant_error")

    final = _query(
        client.app,
        "SELECT c.status, p.archived_at FROM colleague c "
        "JOIN participant p ON p.id = c.participant_id WHERE c.id = :c",
        {"c": colleague["id"]},
    )[0]
    assert final[0] == "archived"
    assert final[1] is not None
    released = _query(
        client.app,
        "SELECT released_at FROM assignment WHERE id = :a",
        {"a": str(assignment_id)},
    )[0][0]
    assert released is not None
    revoked = _query(
        client.app,
        "SELECT revoked_at FROM api_token WHERE assignment_id = :a",
        {"a": str(assignment_id)},
    )
    assert all(row[0] is not None for row in revoked)


# --------------------------------------------- token issuance vs archive race


def test_token_issue_waits_for_archive_and_is_refused(client, session_factory):
    csrf, owner_id = _bootstrap(client)
    colleague, project, task = _started_task(client, csrf, handle="issuer")
    _start_task(client, csrf, task["id"], colleague["participant_id"])
    assert _spec(client, csrf, task["id"], 3).status_code == 201
    assignment_id = uuid.UUID(str(_assignment_row(client.app, task["id"])[0]))

    blocker = session_factory()
    try:
        locked = blocker.execute(
            select(Colleague)
            .where(Colleague.id == uuid.UUID(colleague["id"]))
            .with_for_update()
        ).scalar_one()
        locked.status = "archived"
        blocker.flush()
        blocker.execute(
            text("UPDATE participant SET archived_at = now() WHERE id = :p"),
            {"p": colleague["participant_id"]},
        )
        blocker.flush()

        def issue_in_own_session():
            db = session_factory()
            try:
                project_row = db.get(Project, uuid.UUID(project["id"]))
                issuer = db.get(Participant, uuid.UUID(owner_id))
                token, raw = harness.create_project_token(
                    db,
                    project=project_row,
                    issuer=issuer,
                    membership_role="owner",
                    name="harness",
                    scopes=HARNESS_SCOPES,
                    assignment_id=assignment_id,
                    expires_in_days=7,
                    now=utcnow(),
                    settings=client.app.state.settings,
                    request_id="dog01-token-race",
                    ip=None,
                )
                db.commit()
                return raw
            finally:
                db.close()

        thread, box = _run_in_thread(issue_in_own_session)
        time.sleep(0.8)
        assert thread.is_alive(), "token issuance must wait for the colleague lock"
        assert _query(
            client.app,
            "SELECT count(*) FROM api_token WHERE assignment_id = :a",
            {"a": str(assignment_id)},
        )[0][0] == 0
        blocker.commit()
        thread.join(timeout=10)
        assert not thread.is_alive()
        assert "error" in box, "token issuance must be refused after archive"
        assert isinstance(box["error"], DomainError)
        assert box["error"].status_code == 422
        assert box["error"].reason_code == "external_colleague_required"
    finally:
        blocker.close()

    assert _query(
        client.app,
        "SELECT count(*) FROM api_token WHERE assignment_id = :a",
        {"a": str(assignment_id)},
    )[0][0] == 0


# ----------------------------------------------- idempotent replay checks


def test_idempotent_replay_is_refused_after_disable_and_stale_after_enable(client):
    csrf, _ = _bootstrap(client)
    colleague, project, task = _started_task(client, csrf, handle="replay")
    _start_task(client, csrf, task["id"], colleague["participant_id"])
    assert _spec(client, csrf, task["id"], 3).status_code == 201
    assignment_id = str(_assignment_row(client.app, task["id"])[0])
    issued = _issue_token(
        client, csrf, project_id=project["id"], assignment_id=assignment_id
    )
    assert issued.status_code == 201, issued.text
    raw = issued.json()["raw_token"]

    claim_key = uuid.uuid4().hex
    claim_headers = {
        "Authorization": f"Bearer {raw}",
        "Idempotency-Key": claim_key,
    }
    first = client.post(
        f"/api/v1/harness/assignments/{assignment_id}/claim",
        json={"version": 1},
        headers=claim_headers,
    )
    assert first.status_code == 200, first.text
    # Replay while the colleague is active and the version matches: allowed.
    again = client.post(
        f"/api/v1/harness/assignments/{assignment_id}/claim",
        json={"version": 1},
        headers=claim_headers,
    )
    assert again.status_code == 200, again.text
    assert again.json() == first.json()

    renew_key = uuid.uuid4().hex
    renew_headers = {
        "Authorization": f"Bearer {raw}",
        "Idempotency-Key": renew_key,
    }
    renewed = client.post(
        f"/api/v1/harness/assignments/{assignment_id}/renew",
        json={"version": 2},
        headers=renew_headers,
    )
    assert renewed.status_code == 200, renewed.text

    assert _lifecycle(client, csrf, colleague["id"], "disable").status_code == 200

    # Stored success is no longer served after disable.
    replay_claim = client.post(
        f"/api/v1/harness/assignments/{assignment_id}/claim",
        json={"version": 1},
        headers=claim_headers,
    )
    assert replay_claim.status_code == 403, replay_claim.text
    assert replay_claim.json()["reason_code"] == "external_colleague_required"
    replay_renew = client.post(
        f"/api/v1/harness/assignments/{assignment_id}/renew",
        json={"version": 2},
        headers=renew_headers,
    )
    assert replay_renew.status_code == 403, replay_renew.text
    assert replay_renew.json()["reason_code"] == "external_colleague_required"

    # After re-enabling the executor is active again, but the assignment
    # version was bumped by disable: the old stored success is stale now.
    assert _lifecycle(client, csrf, colleague["id"], "enable").status_code == 200
    stale_claim = client.post(
        f"/api/v1/harness/assignments/{assignment_id}/claim",
        json={"version": 1},
        headers=claim_headers,
    )
    assert stale_claim.status_code == 409, stale_claim.text
    assert stale_claim.json()["reason_code"] == "stale_version"
    stale_renew = client.post(
        f"/api/v1/harness/assignments/{assignment_id}/renew",
        json={"version": 2},
        headers=renew_headers,
    )
    assert stale_renew.status_code == 409, stale_renew.text
    assert stale_renew.json()["reason_code"] == "stale_version"

    # Archive revokes access again and the replay is refused.
    assert _lifecycle(client, csrf, colleague["id"], "archive").status_code == 200
    archived_replay = client.post(
        f"/api/v1/harness/assignments/{assignment_id}/claim",
        json={"version": 1},
        headers=claim_headers,
    )
    assert archived_replay.status_code == 403, archived_replay.text
    # Archive revokes the assignment token: the replay is refused already at
    # authentication (or, if the token survived, by the executor guard).
    assert archived_replay.json()["reason_code"] in {
        "token_revoked",
        "external_colleague_required",
    }


# ----------------------------------------------------- #5 archived pair data


def test_archived_legacy_colleague_repair_creates_archived_participant(client, engine):
    csrf, _ = _bootstrap(client)
    colleague = _create_colleague(client, csrf, kind="external", handle="legacy")
    old_participant = colleague["participant_id"]
    # Simulate a legacy card without a participant link, already archived.
    _exec(
        engine,
        "UPDATE colleague SET participant_id = NULL, status = 'archived' WHERE id = :c",
        {"c": colleague["id"]},
    )
    _exec(engine, "DELETE FROM participant WHERE id = :p", {"p": old_participant})

    repaired = client.post(
        "/api/v1/colleagues/participants/repair",
        headers={"X-CSRF-Token": csrf},
    )
    assert repaired.status_code == 200, repaired.text
    assert colleague["id"] in repaired.json()["linked"]
    row = _query(
        client.app,
        "SELECT p.archived_at, c.status FROM colleague c "
        "JOIN participant p ON p.id = c.participant_id WHERE c.id = :c",
        {"c": colleague["id"]},
    )[0]
    assert row[1] == "archived"
    assert row[0] is not None

    # Repair is idempotent: a second call links nothing new.
    second = client.post(
        "/api/v1/colleagues/participants/repair",
        headers={"X-CSRF-Token": csrf},
    )
    assert second.status_code == 200
    assert second.json()["linked"] == []


def test_archived_participant_is_refused_even_when_colleague_row_is_active(client, engine):
    csrf, _ = _bootstrap(client)
    colleague, project, task = _started_task(client, csrf, handle="split")
    _start_task(client, csrf, task["id"], colleague["participant_id"])
    # Old inconsistent pair: participant archived, colleague still active.
    _exec(
        engine,
        "UPDATE participant SET archived_at = now() WHERE id = :p",
        {"p": colleague["participant_id"]},
    )
    assert _spec(client, csrf, task["id"], 3).status_code == 201
    assignment_id = str(_assignment_row(client.app, task["id"])[0])
    issued = _issue_token(
        client, csrf, project_id=project["id"], assignment_id=assignment_id
    )
    assert issued.status_code == 422, issued.text
    assert issued.json()["reason_code"] == "external_colleague_required"


def test_migration_0034_reconciles_non_empty_0033_data(app, client, postgres_url, engine):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])
    # Internal colleague with a revision row that must stay untouched.
    internal = _create_colleague(
        client,
        csrf,
        kind="internal",
        config_id=config["id"],
        persona="You are Alice.",
        handle="alice",
        name="Alice",
    )
    # External executor with an active assignment and an issued token.
    colleague, project, task = _started_task(client, csrf, handle="rex")
    _start_task(client, csrf, task["id"], colleague["participant_id"])
    assert _spec(client, csrf, task["id"], 3).status_code == 201
    assignment_id = str(_assignment_row(client.app, task["id"])[0])
    issued = _issue_token(
        client, csrf, project_id=project["id"], assignment_id=assignment_id
    )
    assert issued.status_code == 201, issued.text
    # Human with an active session that will belong to an archived participant.
    human_id = _create_participant(
        client, csrf, handle="mia", email="mia@example.com", password="mia long password"
    ).json()["participant"]["id"]
    _login(client, email="mia@example.com", password="mia long password")

    revisions_before = _query(
        app,
        "SELECT id, revision_number, persona_text FROM colleague_revision ORDER BY id",
    )
    assert revisions_before, "expected at least one colleague revision"

    alembic_config = Config(str(BACKEND_DIR / "alembic.ini"))
    command.downgrade(alembic_config, "0033_document_proposals")

    # Legacy 0033 state: archived participant paired with an active colleague,
    # unrevoked assignment token and a live session of an archived human.
    _exec(
        engine,
        "UPDATE participant SET archived_at = now() WHERE id = :p",
        {"p": colleague["participant_id"]},
    )
    _exec(engine, "UPDATE colleague SET status = 'active' WHERE id = :c", {"c": colleague["id"]})
    _exec(
        engine,
        "UPDATE participant SET archived_at = now() WHERE id = :p",
        {"p": human_id},
    )
    token_before = _query(
        app, "SELECT revoked_at FROM api_token WHERE assignment_id = :a", {"a": assignment_id}
    )[0][0]
    assert token_before is None

    command.upgrade(alembic_config, "head")

    reconciled = _query(
        app,
        "SELECT status FROM colleague WHERE id = :c",
        {"c": colleague["id"]},
    )[0][0]
    assert reconciled == "archived"
    assert _query(
        app,
        "SELECT revoked_at FROM api_token WHERE assignment_id = :a",
        {"a": assignment_id},
    )[0][0] is not None
    assert _query(
        app,
        "SELECT revoked_at FROM session WHERE participant_id = :p",
        {"p": human_id},
    )[0][0] is not None
    revisions_after = _query(
        app,
        "SELECT id, revision_number, persona_text FROM colleague_revision ORDER BY id",
    )
    assert revisions_after == revisions_before
    # History stays: the assignment and task still exist.
    assert _query(
        app, "SELECT count(*) FROM assignment WHERE id = :a", {"a": assignment_id}
    )[0][0] == 1
    # The internal colleague stayed active (consistent pair).
    assert _query(
        app, "SELECT status FROM colleague WHERE id = :c", {"c": internal["id"]}
    )[0][0] == "active"

    # Re-running the migration on consistent data is a safe no-op.
    command.upgrade(alembic_config, "head")
    assert _query(
        app,
        "SELECT id, revision_number, persona_text FROM colleague_revision ORDER BY id",
    ) == revisions_before
    assert _query(
        app,
        "SELECT status FROM colleague WHERE id = :c",
        {"c": colleague["id"]},
    )[0][0] == "archived"
