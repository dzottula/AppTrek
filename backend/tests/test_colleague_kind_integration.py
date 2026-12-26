"""Integration tests for colleague kind: internal vs external (ADR-057).

Covers creation rules, PATCH kind round trip with preserved identity and
revisions, the external 409 on ``complete``, honest statistics, mention
scheduling skips and the external-executor invariant on harness token
issuance and claim. Requires a real PostgreSQL (``APPTREK_IT=1``).
"""

import pathlib
import uuid

import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text
from sqlalchemy.orm import sessionmaker

from app.config import Settings
from app.main import create_app
from app.services import colleague_runtime

BACKEND_DIR = pathlib.Path(__file__).resolve().parents[1]

pytestmark = pytest.mark.integration

OWNER_EMAIL = "owner@example.com"
OWNER_PASSWORD = "correct horse battery staple"
OWNER_HANDLE = "owner"

FAKE_BASE_URL = "http://127.0.0.1:9999/v1"
MODEL = "qwen4-35b-a3b"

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
        app_secret_key="unit-test-secret-key-for-colleague-kind",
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


def _create_colleague(
    client: TestClient,
    csrf: str,
    *,
    kind: str = "internal",
    config_id: str | None = None,
    persona: str | None = None,
    handle: str = "alice",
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
    response = client.post(
        "/api/v1/colleagues", json=body, headers={"X-CSRF-Token": csrf}
    )
    assert response.status_code == 201, response.text
    return response.json()["colleague"]


def _patch_colleague(client: TestClient, csrf: str, colleague_id: str, body: dict):
    return client.patch(
        f"/api/v1/colleagues/{colleague_id}",
        json=body,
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


def _add_member(
    client: TestClient, csrf: str, *, project_id: str, participant_id: str
) -> None:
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


def _command(
    client: TestClient, csrf: str, task_id: str, name: str, version: int, **extra
):
    response = client.post(
        f"/api/v1/tasks/{task_id}/commands",
        json={"command": name, "expected_version": version, **extra},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 200, response.text
    return response.json()


def _open_assignment(
    client: TestClient,
    csrf: str,
    *,
    project_id: str,
    assignee_id: str,
) -> str:
    task = _create_task(client, csrf, project_id=project_id)
    _command(client, csrf, task["id"], "plan", 1)
    _command(
        client, csrf, task["id"], "start", 2, assignee_participant_id=assignee_id
    )
    return _active_assignment_id(client.app, task["id"])


def _active_assignment_id(app, task_id: str) -> str:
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
    scopes: list[str] | None = None,
):
    return client.post(
        f"/api/v1/projects/{project_id}/tokens",
        json={
            "name": "harness",
            "scopes": scopes
            or [
                "assignment:read",
                "assignment:claim",
                "submission:write",
                "blocker:write",
                "review:request",
            ],
            "assignment_id": assignment_id,
            "expires_in_days": 7,
        },
        headers={
            "X-CSRF-Token": csrf,
            "Idempotency-Key": uuid.uuid4().hex,
        },
    )


def _claim(client: TestClient, raw_token: str, assignment_id: str, version: int):
    return client.post(
        f"/api/v1/harness/assignments/{assignment_id}/claim",
        json={"version": version},
        headers={
            "Authorization": f"Bearer {raw_token}",
            "Idempotency-Key": uuid.uuid4().hex,
        },
    )


def _ensure_participant(session_factory, colleague_id: str) -> str:
    from app.models.gateway import Colleague

    with session_factory() as db:
        colleague = db.get(Colleague, uuid.UUID(colleague_id))
        participant = colleague_runtime.ensure_colleague_participant(db, colleague)
        db.commit()
        return str(participant.id)


def _query(app, sql: str, params: dict | None = None):
    engine = create_engine(app.state.settings.database_url)
    try:
        with engine.begin() as connection:
            return connection.execute(text(sql), params or {}).all()
    finally:
        engine.dispose()


def _run(app, sql: str, params: dict | None = None) -> None:
    engine = create_engine(app.state.settings.database_url)
    try:
        with engine.begin() as connection:
            connection.execute(text(sql), params or {})
    finally:
        engine.dispose()


def _audit_count(app, action: str, result: str) -> int:
    rows = _query(
        app,
        "SELECT count(*) FROM audit_event WHERE action = :a AND result = :r",
        {"a": action, "r": result},
    )
    return int(rows[0][0])


# ------------------------------------------------------------------- tests


def test_create_internal_and_external_colleagues(client: TestClient):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])

    internal = _create_colleague(
        client,
        csrf,
        kind="internal",
        config_id=config["id"],
        persona="You are Alice.",
        handle="alice",
    )
    assert internal["kind"] == "internal"
    # DOG-01: an internal colleague gets its linked AI participant right away,
    # just like an external one — no manual "link" step is needed.
    assert internal["participant_id"] is not None
    linked = _query(
        client.app,
        "SELECT kind, handle FROM participant WHERE id = :p",
        {"p": internal["participant_id"]},
    )
    assert linked == [("ai", "ai_alice")]
    assert internal["archived"] is False
    assert internal["revision"]["model_config_id"] == config["id"]
    assert internal["revision"]["persona_text"] == "You are Alice."

    bare = _create_colleague(client, csrf, kind="external", handle="extern")
    assert bare["kind"] == "external"
    # An external colleague must be assignable right away: the AI participant
    # exists from the start.
    assert bare["participant_id"] is not None
    assert bare["revision"] is None

    with_persona = _create_colleague(
        client, csrf, kind="external", persona="External notes", handle="helper"
    )
    assert with_persona["kind"] == "external"
    assert with_persona["participant_id"] is not None
    assert with_persona["revision"] is not None
    assert with_persona["revision"]["model_config_id"] is None
    assert with_persona["revision"]["persona_text"] == "External notes"

    listed = client.get("/api/v1/colleagues").json()["colleagues"]
    kinds = {entry["handle"]: entry["kind"] for entry in listed}
    assert kinds == {"alice": "internal", "extern": "external", "helper": "external"}


def test_create_colleague_validation(client: TestClient):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])

    # internal requires a persona and a model config
    no_persona = client.post(
        "/api/v1/colleagues",
        json={"name": "A", "handle": "aaa", "role": "developer", "kind": "internal",
              "model_config_id": config["id"]},
        headers={"X-CSRF-Token": csrf},
    )
    assert no_persona.status_code == 422
    assert no_persona.json()["reason_code"] == "invalid_colleague_config"

    no_model = client.post(
        "/api/v1/colleagues",
        json={"name": "A", "handle": "aab", "role": "developer", "kind": "internal",
              "persona_text": "p"},
        headers={"X-CSRF-Token": csrf},
    )
    assert no_model.status_code == 422
    assert no_model.json()["reason_code"] == "invalid_colleague_config"

    # external forbids a model binding in create
    with_model = client.post(
        "/api/v1/colleagues",
        json={"name": "E", "handle": "eee", "role": "developer", "kind": "external",
              "model_config_id": config["id"]},
        headers={"X-CSRF-Token": csrf},
    )
    assert with_model.status_code == 422
    assert with_model.json()["reason_code"] == "invalid_colleague_config"

    # the system secretary can only be internal
    secretary = client.post(
        "/api/v1/colleagues",
        json={"name": "Даша", "handle": "masha", "role": "system_secretary",
              "kind": "external"},
        headers={"X-CSRF-Token": csrf},
    )
    assert secretary.status_code == 422
    assert secretary.json()["reason_code"] == "invalid_colleague_config"

    # nothing was created
    assert client.get("/api/v1/colleagues").json()["colleagues"] == []


def test_patch_kind_round_trip_preserves_identity(
    client: TestClient, session_factory
):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])
    colleague = _create_colleague(
        client, csrf, kind="internal", config_id=config["id"],
        persona="You are Bob.", handle="bob",
    )
    participant_id = _ensure_participant(session_factory, colleague["id"])

    # internal → external: no model data required, nothing else changes
    patched = _patch_colleague(client, csrf, colleague["id"], {"kind": "external"})
    assert patched.status_code == 200, patched.text
    body = patched.json()["colleague"]
    assert body["id"] == colleague["id"]
    assert body["handle"] == colleague["handle"]
    assert body["kind"] == "external"
    assert body["participant_id"] == participant_id
    assert body["revision"]["model_config_id"] == config["id"]
    assert body["revision"]["persona_text"] == "You are Bob."
    revisions = client.get(
        f"/api/v1/colleagues/{colleague['id']}/revisions"
    ).json()["revisions"]
    assert [r["revision_number"] for r in revisions] == [1]

    # external → internal without a body model: the active revision already
    # carries a model binding, so no new revision is needed.
    back = _patch_colleague(client, csrf, colleague["id"], {"kind": "internal"})
    assert back.status_code == 200, back.text
    body = back.json()["colleague"]
    assert body["kind"] == "internal"
    assert body["revision"]["revision_number"] == 1
    assert body["revision"]["model_config_id"] == config["id"]

    # external → internal with an explicit model: new revision with fallback
    # persona (the persona of the last revision).
    to_external = _patch_colleague(client, csrf, colleague["id"], {"kind": "external"})
    assert to_external.status_code == 200
    to_internal = _patch_colleague(
        client, csrf, colleague["id"],
        {"kind": "internal", "model_config_id": config["id"]},
    )
    assert to_internal.status_code == 200, to_internal.text
    body = to_internal.json()["colleague"]
    assert body["revision"]["revision_number"] == 2
    assert body["revision"]["model_config_id"] == config["id"]
    assert body["revision"]["persona_text"] == "You are Bob."

    # explicit persona replaces the inherited one
    to_external = _patch_colleague(client, csrf, colleague["id"], {"kind": "external"})
    assert to_external.status_code == 200
    to_internal = _patch_colleague(
        client, csrf, colleague["id"],
        {"kind": "internal", "model_config_id": config["id"],
         "persona_text": "Fresh persona"},
    )
    assert to_internal.status_code == 200, to_internal.text
    assert to_internal.json()["colleague"]["revision"]["revision_number"] == 3
    assert to_internal.json()["colleague"]["revision"]["persona_text"] == "Fresh persona"

    # a bare external colleague without any model binding cannot go internal
    bare = _create_colleague(client, csrf, kind="external", handle="nocfg")
    denied = _patch_colleague(client, csrf, bare["id"], {"kind": "internal"})
    assert denied.status_code == 422
    assert denied.json()["reason_code"] == "invalid_colleague_config"
    assert "model" in denied.json()["detail"]

    # switching to external must not carry model/persona fields
    bad = _patch_colleague(
        client, csrf, colleague["id"],
        {"kind": "external", "persona_text": "nope"},
    )
    assert bad.status_code == 422
    assert bad.json()["reason_code"] == "invalid_colleague_config"

    # no-op PATCH does not audit anything
    noop = _patch_colleague(client, csrf, colleague["id"], {"kind": "internal"})
    assert noop.status_code == 200
    assert noop.json()["colleague"]["kind"] == "internal"
    changes = _query(
        client.app,
        "SELECT details FROM audit_event WHERE action = 'colleague.kind.change'",
    )
    assert len(changes) == 6
    directions = {row[0]["from"] + "->" + row[0]["to"] for row in changes}
    assert directions == {"internal->external", "external->internal"}


def test_system_secretary_cannot_become_external(client: TestClient):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])
    secretary = _create_colleague(
        client, csrf, kind="internal", config_id=config["id"],
        persona="You are Даша.", handle="masha", role="system_secretary",
    )
    patched = _patch_colleague(client, csrf, secretary["id"], {"kind": "external"})
    assert patched.status_code == 422
    assert patched.json()["reason_code"] == "invalid_colleague_config"
    reloaded = client.get(f"/api/v1/colleagues/{secretary['id']}").json()["colleague"]
    assert reloaded["kind"] == "internal"


def test_complete_external_is_rejected_with_audit(client: TestClient):
    csrf, _ = _bootstrap(client)
    colleague = _create_colleague(client, csrf, kind="external", handle="extern")
    response = client.post(
        f"/api/v1/colleagues/{colleague['id']}/complete",
        json={"purpose": "chat", "messages": [{"role": "user", "content": "hi"}]},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 409
    assert response.json()["reason_code"] == "colleague_external"
    assert _audit_count(client.app, "model.run.complete", "deny") == 1
    assert _audit_count(client.app, "model.run.complete", "allow") == 0


def test_external_revision_is_persona_only(client: TestClient):
    csrf, _ = _bootstrap(client)
    colleague = _create_colleague(client, csrf, kind="external", handle="extern")
    response = client.post(
        f"/api/v1/colleagues/{colleague['id']}/revisions",
        json={"persona_text": "External persona v2"},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    revision = response.json()["revision"]
    # First persona-only revision: no earlier revision exists.
    assert revision["revision_number"] == 1
    assert revision["model_config_id"] is None

    with_model = client.post(
        f"/api/v1/colleagues/{colleague['id']}/revisions",
        json={"persona_text": "x", "model_config_id": str(uuid.uuid4())},
        headers={"X-CSRF-Token": csrf},
    )
    assert with_model.status_code == 422
    assert with_model.json()["reason_code"] == "invalid_colleague_config"


def test_stats_are_honest(client: TestClient, session_factory):
    csrf, owner = _bootstrap(client)
    project = _create_project(client, csrf)
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])

    # Legacy internal colleague without a participant (created before DOG-01,
    # simulated directly in the DB): no work data exists at all.
    lonely_id = str(uuid.uuid4())
    _run(
        client.app,
        "INSERT INTO colleague (id, name, handle, role, kind, status, created_by) "
        "VALUES (:id, 'Lonely', 'lonely', 'developer', 'internal', 'active', :owner)",
        {"id": lonely_id, "owner": owner},
    )
    stats = client.get(f"/api/v1/colleagues/{lonely_id}/stats").json()["stats"]
    assert stats["kind"] == "internal"
    assert stats["assignments_total"] is None
    assert stats["submissions_total"] is None
    assert stats["reviews_total"] is None
    # Real zero: the gateway really has no runs for this colleague.
    assert stats["model_runs_total"] == 0

    # External colleague: participant exists, no model runs ever happened.
    external = _create_colleague(client, csrf, kind="external", handle="extern")
    stats = client.get(f"/api/v1/colleagues/{external['id']}/stats").json()["stats"]
    assert stats["kind"] == "external"
    assert stats["assignments_total"] == 0
    assert stats["submissions_total"] == 0
    assert stats["reviews_total"] == 0
    assert stats["model_runs_total"] is None

    # Real work rows move the counters to real counts.
    task = _create_task(client, csrf, project_id=project["id"])
    participant_id = external["participant_id"]
    owner_uuid = str(uuid.UUID(owner))
    participant_uuid = str(uuid.UUID(participant_id))
    _run(
        client.app,
        "INSERT INTO assignment (id, task_id, participant_id, role, assigned_by, assigned_at) "
        "VALUES (:id, :task, :p, 'assignee', :owner, now())",
        {"id": str(uuid.uuid4()), "task": task["id"], "p": participant_uuid,
         "owner": owner_uuid},
    )
    spec_id = str(uuid.uuid4())
    _run(
        client.app,
        "INSERT INTO spec_revision (id, task_id, number, body, created_by) "
        "VALUES (:id, :task, 1, 'body', :owner)",
        {"id": spec_id, "task": task["id"], "owner": owner_uuid},
    )
    run_id = str(uuid.uuid4())
    _run(
        client.app,
        "INSERT INTO run (id, task_id, kind) VALUES (:id, :task, 'external')",
        {"id": run_id, "task": task["id"]},
    )
    submission_id = str(uuid.uuid4())
    _run(
        client.app,
        "INSERT INTO submission (id, task_id, run_id, spec_revision_id, summary, "
        "payload, created_by, executor_participant_id) "
        "VALUES (:id, :task, :run, :spec, 's', '{}', :p, :p)",
        {"id": submission_id, "task": task["id"], "run": run_id, "spec": spec_id,
         "p": participant_uuid},
    )
    _run(
        client.app,
        "INSERT INTO review (id, submission_id, reviewer_participant_id, verdict) "
        "VALUES (:id, :sub, :p, 'approve')",
        {"id": str(uuid.uuid4()), "sub": submission_id, "p": participant_uuid},
    )
    stats = client.get(f"/api/v1/colleagues/{external['id']}/stats").json()["stats"]
    assert stats["assignments_total"] == 1
    assert stats["submissions_total"] == 1
    assert stats["reviews_total"] == 1


def test_schedule_mentions_skips_external_colleague(
    client: TestClient, session_factory
):
    from app.models.colleague_runtime import ColleagueRun
    from sqlalchemy import select

    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])
    project = _create_project(client, csrf)
    internal = _create_colleague(
        client, csrf, kind="internal", config_id=config["id"],
        persona="p", handle="alice",
    )
    external = _create_colleague(client, csrf, kind="external", handle="extern")

    discussion = client.post(
        f"/api/v1/projects/{project['id']}/discussions",
        json={"title": "Design"},
        headers={"X-CSRF-Token": csrf},
    ).json()["discussion"]
    version = client.get(
        f"/api/v1/discussions/{discussion['id']}"
    ).json()["discussion"]["version"]
    posted = client.post(
        f"/api/v1/discussions/{discussion['id']}/messages",
        json={"expected_version": version, "body": "@alice и @extern посмотрите"},
        headers={"X-CSRF-Token": csrf},
    )
    assert posted.status_code == 201, posted.text

    with session_factory() as db:
        runs = db.execute(select(ColleagueRun)).scalars().all()
    assert len(runs) == 1
    assert str(runs[0].colleague_id) == internal["id"]
    assert str(runs[0].colleague_id) != external["id"]


def test_token_and_claim_require_external_colleague(
    client: TestClient, session_factory
):
    csrf, owner = _bootstrap(client)
    project = _create_project(client, csrf)
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])
    internal = _create_colleague(
        client, csrf, kind="internal", config_id=config["id"],
        persona="p", handle="bob",
    )
    participant_id = _ensure_participant(session_factory, internal["id"])
    _add_member(client, csrf, project_id=project["id"], participant_id=participant_id)

    assignment = _open_assignment(
        client, csrf, project_id=project["id"], assignee_id=participant_id
    )

    # An AI assignee without an external colleague cannot be delegated out.
    bound = _issue_token(
        client, csrf, project_id=project["id"], assignment_id=assignment
    )
    assert bound.status_code == 422, bound.text
    assert bound.json()["reason_code"] == "external_colleague_required"
    assert _audit_count(client.app, "token.create", "deny") == 1

    # Unbound tokens still exist, but claiming the delegated task is denied.
    unbound = _issue_token(client, csrf, project_id=project["id"])
    assert unbound.status_code == 201, unbound.text
    denied = _claim(client, unbound.json()["raw_token"], assignment, version=1)
    assert denied.status_code == 403, denied.text
    assert denied.json()["reason_code"] == "external_colleague_required"
    assert _audit_count(client.app, "harness.deny", "deny") == 1

    # Registering the same colleague as external (same identity) unlocks
    # delegation: id, handle and participant persist.
    patched = _patch_colleague(
        client, csrf, internal["id"], {"kind": "external"}
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["colleague"]["participant_id"] == participant_id

    granted = _issue_token(
        client, csrf, project_id=project["id"], assignment_id=assignment
    )
    assert granted.status_code == 201, granted.text
    claimed = _claim(client, granted.json()["raw_token"], assignment, version=1)
    assert claimed.status_code == 200, claimed.text


def test_human_executor_with_token_is_unchanged(client: TestClient):
    csrf, owner = _bootstrap(client)
    project = _create_project(client, csrf)
    assignment = _open_assignment(
        client, csrf, project_id=project["id"], assignee_id=owner
    )
    granted = _issue_token(
        client, csrf, project_id=project["id"], assignment_id=assignment
    )
    assert granted.status_code == 201, granted.text
    claimed = _claim(
        client, granted.json()["raw_token"], assignment, version=1
    )
    assert claimed.status_code == 200, claimed.text
