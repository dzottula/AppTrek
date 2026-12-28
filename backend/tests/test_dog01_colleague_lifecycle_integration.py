"""DOG-01.1 — colleague lifecycle, identity link, edit and external info.

Covers the mandatory backend checklist: internal/external creation with a
linked participant, 1:1 link uniqueness, idempotent repair of legacy links,
identity and history preservation, handle conflict diagnostics, project
membership vs archiving, disable/enable, archive/restore, refusal of a new
assignment to a disabled colleague, claim/renew/submit refusal after disable,
token revocation, no automatic restoration of old powers and permissions of
admin / project owner / regular member, secretary and project lead
protection. Requires a real PostgreSQL (``APPTREK_IT=1``).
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
        app_secret_key="unit-test-secret-key-for-dog01-lifecycle",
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
    kind: str = "external",
    config_id: str | None = None,
    persona: str | None = None,
    handle: str = "worker",
    is_system_secretary: bool = False,
    name: str | None = None,
    **extra,
) -> dict:
    body: dict = {
        "name": name or handle.title(),
        "handle": handle,
        "kind": kind,
        **extra,
    }
    if is_system_secretary:
        body["is_system_secretary"] = True
    if persona is not None:
        body["persona_text"] = persona
    if config_id is not None:
        body["model_config_id"] = config_id
    response = client.post(
        "/api/v1/colleagues", json=body, headers={"X-CSRF-Token": csrf}
    )
    assert response.status_code == 201, response.text
    return response.json()["colleague"]


def _patch(client: TestClient, csrf: str, colleague_id: str, body: dict):
    return client.patch(
        f"/api/v1/colleagues/{colleague_id}",
        json=body,
        headers={"X-CSRF-Token": csrf},
    )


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


def _add_member(
    client: TestClient,
    csrf: str,
    *,
    project_id: str,
    participant_id: str,
    role: str = "member",
):
    return client.post(
        f"/api/v1/projects/{project_id}/members",
        json={"participant_id": participant_id, "role": role},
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


def _assignment_row(client: TestClient, task_id: str):
    rows = _query(
        client.app,
        "SELECT id, version, claim_token_id, released_at FROM assignment "
        "WHERE task_id = :t ORDER BY assigned_at DESC",
        {"t": task_id},
    )
    return rows[0] if rows else None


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
            "scopes": scopes or HARNESS_SCOPES,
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


def _renew(client: TestClient, raw_token: str, assignment_id: str, version: int):
    return client.post(
        f"/api/v1/harness/assignments/{assignment_id}/renew",
        json={"version": version},
        headers={
            "Authorization": f"Bearer {raw_token}",
            "Idempotency-Key": uuid.uuid4().hex,
        },
    )


def _submit(client: TestClient, raw_token: str, assignment_id: str, version: int):
    return client.post(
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
        headers={
            "Authorization": f"Bearer {raw_token}",
            "Idempotency-Key": uuid.uuid4().hex,
        },
    )


def _query(app, sql: str, params: dict | None = None):
    engine = create_engine(app.state.settings.database_url)
    try:
        with engine.begin() as connection:
            return [tuple(row) for row in connection.execute(text(sql), params or {}).all()]
    finally:
        engine.dispose()


def _run(app, sql: str, params: dict | None = None) -> None:
    engine = create_engine(app.state.settings.database_url)
    try:
        with engine.begin() as connection:
            connection.execute(text(sql), params or {})
    finally:
        engine.dispose()


def _audit_count(app, action: str) -> int:
    rows = _query(
        app,
        "SELECT count(*) FROM audit_event WHERE action = :a AND result = 'allow'",
        {"a": action},
    )
    return int(rows[0][0])


def _claimed_work(client: TestClient, csrf: str, *, handle: str = "worker"):
    """External colleague in a project with a started task, spec, token and a
    claimed lease. Returns the pieces needed for harness/archive assertions."""

    colleague = _create_colleague(client, csrf, kind="external", handle=handle)
    participant_id = colleague["participant_id"]
    project = _create_project(client, csrf, slug=f"{handle}-p")
    assert _add_member(
        client, csrf, project_id=project["id"], participant_id=participant_id
    ).status_code == 201
    task = _create_task(client, csrf, project_id=project["id"])
    assert _command(client, csrf, task["id"], "plan", 1).status_code == 200
    assert _command(
        client, csrf, task["id"], "start", 2, assignee_participant_id=participant_id
    ).status_code == 200
    assert _spec(client, csrf, task["id"], 3).status_code == 201
    assignment_id = str(_assignment_row(client, task["id"])[0])
    token_response = _issue_token(
        client, csrf, project_id=project["id"], assignment_id=assignment_id
    )
    assert token_response.status_code == 201, token_response.text
    token = token_response.json()
    claimed = _claim(client, token["raw_token"], assignment_id, 1)
    assert claimed.status_code == 200, claimed.text
    return {
        "colleague": colleague,
        "participant_id": participant_id,
        "project": project,
        "task": task,
        "assignment_id": assignment_id,
        "token": token,
        "raw_token": token["raw_token"],
    }


# -------------------------------------------------------------------- tests


def test_internal_colleague_gets_linked_participant_and_explicit_link(client):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])

    first = _create_colleague(
        client, csrf, kind="internal", config_id=config["id"],
        persona="You are Alice.", handle="alice", name="Alice",
    )
    second = _create_colleague(
        client, csrf, kind="internal", config_id=config["id"],
        persona="You are Bob.", handle="bobby", name="Bob",
    )
    assert first["participant_id"] is not None
    assert second["participant_id"] is not None
    assert first["participant_id"] != second["participant_id"]

    participants = client.get("/api/v1/participants").json()["participants"]
    by_id = {entry["id"]: entry for entry in participants}
    linked = by_id[first["participant_id"]]
    assert linked["kind"] == "ai"
    assert linked["handle"] == "ai_alice"
    assert linked["colleague_id"] == first["id"]
    assert by_id[second["participant_id"]]["colleague_id"] == second["id"]
    # One colleague — one participant: the link is unique across the list.
    linked_colleagues = [e["colleague_id"] for e in participants if e["colleague_id"]]
    assert len(linked_colleagues) == len(set(linked_colleagues)) == 2

    # The explicit link endpoint is idempotent: same participant, no duplicate.
    again = client.post(
        f"/api/v1/colleagues/{first['id']}/participant",
        headers={"X-CSRF-Token": csrf},
    )
    assert again.status_code == 200, again.text
    assert again.json()["participant_id"] == first["participant_id"]
    assert len(
        _query(
            client.app,
            "SELECT id FROM participant WHERE handle = 'ai_alice'",
        )
    ) == 1


def test_legacy_colleague_link_repair_is_safe_and_idempotent(client):
    csrf, owner = _bootstrap(client)
    colleague_id = str(uuid.uuid4())
    _run(
        client.app,
        "INSERT INTO colleague (id, name, handle, kind, status, created_by, participant_id) "
        "VALUES (:id, 'Legacy', 'legacy', 'internal', 'active', :owner, NULL)",
        {"id": colleague_id, "owner": owner},
    )
    # The legacy card itself is the important part: identity and created_at
    # must survive the repair.
    before = client.get(f"/api/v1/colleagues/{colleague_id}").json()["colleague"]
    assert before["participant_id"] is None
    assert before["handle"] == "legacy"

    repaired = client.post(
        "/api/v1/colleagues/participants/repair", headers={"X-CSRF-Token": csrf}
    )
    assert repaired.status_code == 200, repaired.text
    assert repaired.json()["linked"] == [colleague_id]
    assert repaired.json()["linked_count"] == 1

    after = client.get(f"/api/v1/colleagues/{colleague_id}").json()["colleague"]
    assert after["participant_id"] is not None
    assert after["id"] == colleague_id
    assert after["handle"] == "legacy"
    assert after["name"] == "Legacy"
    assert after["created_at"] == before["created_at"]

    # Second call is a no-op: nothing new is created, nothing is deleted.
    participants_before = len(client.get("/api/v1/participants").json()["participants"])
    second = client.post(
        "/api/v1/colleagues/participants/repair", headers={"X-CSRF-Token": csrf}
    )
    assert second.status_code == 200
    assert second.json()["linked"] == []
    assert second.json()["linked_count"] == 0
    participants_after = len(client.get("/api/v1/participants").json()["participants"])
    assert participants_after == participants_before


def test_handle_conflict_is_diagnosed_on_create_and_rename(client):
    csrf, _ = _bootstrap(client)
    _create_colleague(client, csrf, kind="external", handle="alice")

    duplicate = client.post(
        "/api/v1/colleagues",
        json={"name": "Other", "handle": "alice", "kind": "external"},
        headers={"X-CSRF-Token": csrf},
    )
    assert duplicate.status_code == 409
    body = duplicate.json()
    assert body["reason_code"] == "handle_taken"
    assert "alice-2" in body["detail"]
    assert body["reasons"][0]["reason_code"] == "handle_taken"

    available = client.get("/api/v1/colleagues/handle-availability?handle=alice").json()
    assert available["available"] is False
    assert available["suggestion"] == "alice-2"
    free = client.get("/api/v1/colleagues/handle-availability?handle=fresh-name").json()
    assert free["available"] is True and free["suggestion"] is None

    # A human participant handle is a conflict too.
    _create_participant(client, csrf, handle="carol", email="carol@example.com")
    clash = client.post(
        "/api/v1/colleagues",
        json={"name": "Carol", "handle": "carol", "kind": "external"},
        headers={"X-CSRF-Token": csrf},
    )
    assert clash.status_code == 409
    assert clash.json()["reason_code"] == "handle_taken"

    bob = _create_colleague(client, csrf, kind="external", handle="bob")
    rename = _patch(client, csrf, bob["id"], {"handle": "alice"})
    assert rename.status_code == 409
    assert rename.json()["reason_code"] == "handle_taken"
    # Nothing changed after the rejected rename.
    unchanged = client.get(f"/api/v1/colleagues/{bob['id']}").json()["colleague"]
    assert unchanged["handle"] == "bob"

    ok = _patch(client, csrf, bob["id"], {"handle": "bobby"})
    assert ok.status_code == 200, ok.text
    assert ok.json()["colleague"]["handle"] == "bobby"
    participant_handles = _query(
        client.app,
        "SELECT handle FROM participant WHERE id = :p",
        {"p": bob["participant_id"]},
    )
    assert participant_handles == [("bobby",)]
    # The previous handle stays reserved for mention history.
    reuse = client.post(
        "/api/v1/colleagues",
        json={"name": "Reuse", "handle": "bob", "kind": "external"},
        headers={"X-CSRF-Token": csrf},
    )
    assert reuse.status_code == 409


def test_patch_edits_name_avatar_and_external_info(client):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])
    internal = _create_colleague(
        client, csrf, kind="internal", config_id=config["id"],
        persona="persona", handle="dev", name="Dev",
    )

    edited = _patch(client, csrf, internal["id"], {
        "name": "Dev Updated",
        "portrait_path": "/portraits/dev.webp",
    })
    assert edited.status_code == 200, edited.text
    body = edited.json()["colleague"]
    assert body["name"] == "Dev Updated"
    assert body["is_system_secretary"] is False
    assert "role" not in body
    assert body["portrait_path"] == "/portraits/dev.webp"
    assert body["id"] == internal["id"]
    assert body["handle"] == internal["handle"]
    display = _query(
        client.app,
        "SELECT display_name FROM participant WHERE id = :p",
        {"p": internal["participant_id"]},
    )
    assert display == [("Dev Updated",)]
    assert _audit_count(client.app, "colleague.update") == 1

    cleared = _patch(client, csrf, internal["id"], {"portrait_path": None})
    assert cleared.status_code == 200
    assert cleared.json()["colleague"]["portrait_path"] is None

    # External informational fields; they never bind an AppTrek model.
    external = _create_colleague(
        client, csrf, kind="external", handle="ext",
        external_model="deepseek-v4", external_harness="openclaw",
    )
    assert external["external_model"] == "deepseek-v4"
    assert external["external_harness"] == "openclaw"
    assert external["revision"] is None
    changed = _patch(client, csrf, external["id"], {
        "external_model": "qwen4-35b-a3b",
        "external_harness": "hermes",
    })
    assert changed.status_code == 200
    assert changed.json()["colleague"]["external_model"] == "qwen4-35b-a3b"
    assert changed.json()["colleague"]["external_harness"] == "hermes"
    cleared_ext = _patch(client, csrf, external["id"], {"external_model": None})
    assert cleared_ext.status_code == 200
    assert cleared_ext.json()["colleague"]["external_model"] is None

    # External info is not allowed on an internal colleague.
    wrong = _patch(client, csrf, internal["id"], {"external_model": "x"})
    assert wrong.status_code == 422
    assert wrong.json()["reason_code"] == "invalid_colleague_config"

    # The secretary seat is not edited through the regular patch: neither the
    # removed working role nor the system flag are accepted fields.
    secretary = _create_colleague(
        client, csrf, kind="internal", config_id=config["id"],
        persona="dasha", handle="dasha", is_system_secretary=True,
    )
    denied = _patch(client, csrf, secretary["id"], {"role": "developer"})
    assert denied.status_code == 422
    flag = _patch(client, csrf, secretary["id"], {"is_system_secretary": False})
    assert flag.status_code == 422
    current = client.get(f"/api/v1/colleagues/{secretary['id']}").json()["colleague"]
    assert current["is_system_secretary"] is True


def test_disable_enable_archive_restore_keep_identity_and_history(client):
    csrf, _ = _bootstrap(client)
    colleague = _create_colleague(
        client, csrf, kind="external", handle="cycler", name="Cycler",
        external_model="m", external_harness="h",
    )
    pid = colleague["participant_id"]

    disabled = _lifecycle(client, csrf, colleague["id"], "disable")
    assert disabled.status_code == 200, disabled.text
    assert disabled.json()["colleague"]["status"] == "disabled"
    assert disabled.json()["colleague"]["archived"] is False
    participant = _query(client.app, "SELECT archived_at FROM participant WHERE id = :p", {"p": pid})
    assert participant == [(None,)]
    assert _lifecycle(client, csrf, colleague["id"], "disable").status_code == 200
    assert _audit_count(client.app, "colleague.disable") == 1

    enabled = _lifecycle(client, csrf, colleague["id"], "enable")
    assert enabled.status_code == 200
    assert enabled.json()["colleague"]["status"] == "active"
    assert _lifecycle(client, csrf, colleague["id"], "enable").status_code == 200
    assert _audit_count(client.app, "colleague.enable") == 1

    archived = _lifecycle(client, csrf, colleague["id"], "archive")
    assert archived.status_code == 200, archived.text
    assert archived.json()["colleague"]["status"] == "archived"
    assert archived.json()["colleague"]["archived"] is True
    participant = _query(client.app, "SELECT archived_at FROM participant WHERE id = :p", {"p": pid})
    assert participant[0][0] is not None
    assert _lifecycle(client, csrf, colleague["id"], "archive").status_code == 200
    assert _audit_count(client.app, "colleague.archive") == 1
    # A disabled/archived mix is refused: restore first.
    assert _lifecycle(client, csrf, colleague["id"], "disable").status_code == 409
    assert _lifecycle(client, csrf, colleague["id"], "enable").status_code == 409

    restored = _lifecycle(client, csrf, colleague["id"], "restore")
    assert restored.status_code == 200
    assert restored.json()["colleague"]["status"] == "active"
    participant = _query(client.app, "SELECT archived_at FROM participant WHERE id = :p", {"p": pid})
    assert participant == [(None,)]
    assert _lifecycle(client, csrf, colleague["id"], "restore").status_code == 200
    assert _audit_count(client.app, "colleague.restore") == 1

    # Identity, card and revision history survive the whole cycle.
    final = client.get(f"/api/v1/colleagues/{colleague['id']}").json()["colleague"]
    assert final["id"] == colleague["id"]
    assert final["handle"] == "cycler"
    assert final["name"] == "Cycler"
    assert final["external_model"] == "m"
    assert final["external_harness"] == "h"
    assert final["participant_id"] == pid


def test_project_exclusion_is_not_global_archive(client):
    csrf, _ = _bootstrap(client)
    colleague = _create_colleague(client, csrf, kind="external", handle="teammate")
    pid = colleague["participant_id"]
    project = _create_project(client, csrf)
    path = f"/api/v1/projects/{project['id']}"

    # The participant exists right after creation: no manual link step.
    assert _add_member(client, csrf, project_id=project["id"], participant_id=pid).status_code == 201
    members = client.get(path + "/members").json()["members"]
    member_ids = [m["participant_id"] for m in members]
    assert pid in member_ids and len(member_ids) == 2  # owner + colleague

    removed = client.delete(f"{path}/members/{pid}", headers={"X-CSRF-Token": csrf})
    assert removed.status_code == 200
    remaining = client.get(path + "/members").json()["members"]
    assert pid not in [m["participant_id"] for m in remaining]
    still = client.get(f"/api/v1/colleagues/{colleague['id']}").json()["colleague"]
    assert still["status"] == "active"
    assert still["archived"] is False

    # Re-adding the same colleague to the project works; only one membership.
    assert _add_member(client, csrf, project_id=project["id"], participant_id=pid).status_code == 201
    readded = [m["participant_id"] for m in client.get(path + "/members").json()["members"]]
    assert readded.count(pid) == 1


def test_disabled_colleague_is_refused_by_every_harness_operation(client):
    csrf, _ = _bootstrap(client)
    work = _claimed_work(client, csrf, handle="exec")
    colleague = work["colleague"]
    assignment_id = work["assignment_id"]
    token = work["raw_token"]
    project_id = work["project"]["id"]

    # A new task cannot be assigned to a disabled colleague.
    task2 = _create_task(client, csrf, project_id=project_id)
    assert _command(client, csrf, task2["id"], "plan", 1).status_code == 200
    # A live lease exists and is owned by the token.
    claimed_row = _assignment_row(client, work["task"]["id"])
    assert claimed_row[2] is not None  # claim_token_id
    version_before = int(claimed_row[1])

    disabled = _lifecycle(client, csrf, colleague["id"], "disable")
    assert disabled.status_code == 200

    # Lease is reset on disable, assignment version bumped.
    reset_row = _assignment_row(client, work["task"]["id"])
    assert reset_row[2] is None
    assert int(reset_row[1]) == version_before + 1
    version_after = int(reset_row[1])

    blocked_start = _command(
        client, csrf, task2["id"], "start", 2,
        assignee_participant_id=work["participant_id"],
    )
    assert blocked_start.status_code == 422
    assert blocked_start.json()["reason_code"] == "invalid_assignee"

    auth = {"Authorization": f"Bearer {token}"}
    details = client.get(f"/api/v1/harness/assignments/{assignment_id}", headers=auth)
    assert details.status_code == 403
    assert details.json()["reason_code"] == "external_colleague_required"
    listed = client.get("/api/v1/harness/assignments", headers=auth)
    assert listed.status_code == 403
    assert listed.json()["reason_code"] == "external_colleague_required"
    for name, response in (
        ("claim", _claim(client, token, assignment_id, version_after)),
        ("renew", _renew(client, token, assignment_id, version_after)),
        ("submit", _submit(client, token, assignment_id, version_after)),
    ):
        assert response.status_code == 403, (name, response.text)
        assert response.json()["reason_code"] == "external_colleague_required"

    # Re-enable: the old lease is gone (stale version / not claimed), a fresh
    # claim with the current version works and the submission succeeds.
    assert _lifecycle(client, csrf, colleague["id"], "enable").status_code == 200
    stale = _claim(client, token, assignment_id, version_before)
    assert stale.status_code == 409
    fresh = _claim(client, token, assignment_id, version_after)
    assert fresh.status_code == 200, fresh.text
    submitted = _submit(client, token, assignment_id, version_after + 1)
    assert submitted.status_code == 201, submitted.text


def test_archive_releases_assignment_and_revokes_tokens_without_revival(client):
    csrf, _ = _bootstrap(client)
    work = _claimed_work(client, csrf, handle="arch")
    colleague = work["colleague"]
    assignment_id = work["assignment_id"]
    token = work["raw_token"]
    token_id = work["token"]["token"]["id"]
    task_id = work["task"]["id"]

    archived = _lifecycle(client, csrf, colleague["id"], "archive")
    assert archived.status_code == 200, archived.text
    assert archived.json()["colleague"]["status"] == "archived"

    # Assignment released through the regular path, task is back to planned.
    row = _assignment_row(client, task_id)
    assert row[3] is not None  # released_at
    task = client.get(f"/api/v1/tasks/{task_id}").json()["task"]
    assert task["state"] == "planned"
    assert task["assignee_participant_id"] is None
    events = client.get(f"/api/v1/tasks/{task_id}/events").json()["events"]
    assert any(e["command"] == "unassign" for e in events), events

    # The token bound to the assignment is revoked.
    revoked = _query(client.app, "SELECT revoked_at FROM api_token WHERE id = :t", {"t": token_id})
    assert revoked[0][0] is not None
    refused = client.get(
        f"/api/v1/harness/assignments/{assignment_id}",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert refused.status_code == 403
    assert refused.json()["reason_code"] == "token_revoked"

    restored = _lifecycle(client, csrf, colleague["id"], "restore")
    assert restored.status_code == 200
    assert restored.json()["colleague"]["status"] == "active"
    # Old powers are not revived: token stays revoked, assignment stays
    # released, task stays unassigned.
    revoked_after = _query(client.app, "SELECT revoked_at FROM api_token WHERE id = :t", {"t": token_id})
    assert revoked_after[0][0] is not None
    assert client.get(
        f"/api/v1/harness/assignments/{assignment_id}",
        headers={"Authorization": f"Bearer {token}"},
    ).json()["reason_code"] == "token_revoked"
    assert _assignment_row(client, task_id)[3] is not None
    task_after = client.get(f"/api/v1/tasks/{task_id}").json()["task"]
    assert task_after["state"] == "planned"
    assert task_after["assignee_participant_id"] is None

    # History and counters survive: the assignment row is still counted.
    stats = client.get(f"/api/v1/colleagues/{colleague['id']}/stats").json()["stats"]
    assert stats["assignments_total"] == 1

    # A new cycle is possible manually after restore.
    started = _command(
        client, csrf, task_id, "start", task_after["version"],
        assignee_participant_id=work["participant_id"],
    )
    assert started.status_code == 200, started.text


def test_admin_project_owner_and_member_permissions(client):
    csrf, owner_id = _bootstrap(client)
    colleague = _create_colleague(client, csrf, kind="external", handle="perm")
    cid = colleague["id"]

    # Project owner who is not an instance admin.
    other_id = _create_participant(
        client, csrf, handle="other", email="other@example.com", password="other long password"
    )
    member_id = _create_participant(
        client, csrf, handle="plain", email="plain@example.com", password="plain long password"
    )
    other_csrf = _login(client, email="other@example.com", password="other long password")
    other_project = _create_project(client, other_csrf, slug="other-proj")
    detail = client.get(f"/api/v1/projects/{other_project['id']}").json()["project"]
    assert detail["role"] == "owner"

    for action in ("disable", "enable", "archive", "restore"):
        denied = _lifecycle(client, other_csrf, cid, action)
        assert denied.status_code == 403, (action, denied.text)
    assert _patch(client, other_csrf, cid, {"name": "X"}).status_code == 403
    assert client.post(
        "/api/v1/colleagues",
        json={"name": "Y", "handle": "yyy", "kind": "external"},
        headers={"X-CSRF-Token": other_csrf},
    ).status_code == 403
    assert client.post(
        "/api/v1/colleagues/participants/repair", headers={"X-CSRF-Token": other_csrf}
    ).status_code == 403

    # Regular project member (not admin) is refused too.
    assert _add_member(
        client, other_csrf, project_id=other_project["id"], participant_id=member_id, role="member"
    ).status_code == 201
    member_csrf = _login(client, email="plain@example.com", password="plain long password")
    assert _lifecycle(client, member_csrf, cid, "disable").status_code == 403

    # The instance admin still manages the colleague.
    admin_csrf = _login(client, email=OWNER_EMAIL, password=OWNER_PASSWORD)
    assert _lifecycle(client, admin_csrf, cid, "disable").status_code == 200
    assert _lifecycle(client, admin_csrf, cid, "enable").status_code == 200
    assert _patch(client, admin_csrf, cid, {"name": "Permitted"}).status_code == 200


def test_secretary_and_project_lead_cannot_be_disabled_or_archived(client):
    csrf, owner = _bootstrap(client)
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])
    secretary = _create_colleague(
        client, csrf, kind="internal", config_id=config["id"],
        persona="secretary", handle="dasha", is_system_secretary=True,
    )
    for action in ("disable", "archive"):
        denied = _lifecycle(client, csrf, secretary["id"], action)
        assert denied.status_code == 409, (action, denied.text)
        assert denied.json()["reason_code"] == "transfer_secretary_first"

    # A project lead colleague keeps the protection on disable and archive.
    lead_colleague = _create_colleague(client, csrf, kind="external", handle="coordinator")
    project = _create_project(client, csrf)
    path = f"/api/v1/projects/{project['id']}"
    assert _add_member(
        client, csrf, project_id=project["id"],
        participant_id=lead_colleague["participant_id"],
    ).status_code == 201
    current = client.get(path).json()["project"]
    appointed = client.put(
        path + "/lead",
        json={
            "candidate": lead_colleague["participant_id"],
            "previous": current["lead_id"],
            "version": current["lead_version"],
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert appointed.status_code == 200, appointed.text
    for action in ("disable", "archive"):
        denied = _lifecycle(client, csrf, lead_colleague["id"], action)
        assert denied.status_code == 409, (action, denied.text)
        assert denied.json()["reason_code"] == "transfer_lead_first"


def test_patch_participant_returns_actual_colleague_id(client):
    csrf, owner_id = _bootstrap(client)
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])

    colleague = _create_colleague(
        client, csrf, kind="internal", config_id=config["id"],
        persona="You are Alice.", handle="alice", name="Alice",
    )

    participants = client.get("/api/v1/participants").json()["participants"]
    by_id = {entry["id"]: entry for entry in participants}
    linked = by_id[colleague["participant_id"]]
    assert linked["colleague_id"] == colleague["id"]

    patched = client.patch(
        f"/api/v1/participants/{colleague['participant_id']}",
        json={"display_name": "Alice Patched"},
        headers={"X-CSRF-Token": csrf},
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["participant"]["colleague_id"] == colleague["id"]
    assert patched.json()["participant"]["colleague_id"] == linked["colleague_id"]

    human = client.patch(
        f"/api/v1/participants/{owner_id}",
        json={"display_name": "Owner Patched"},
        headers={"X-CSRF-Token": csrf},
    )
    assert human.status_code == 200, human.text
    assert human.json()["participant"]["colleague_id"] is None


def test_participant_archive_path_revokes_assignment_tokens_and_restore_does_not_revive(client):
    csrf, _ = _bootstrap(client)
    work = _claimed_work(client, csrf, handle="parch")
    pid = work["participant_id"]
    aid = work["assignment_id"]
    tok = work["raw_token"]
    token_id = work["token"]["token"]["id"]
    task_id = work["task"]["id"]
    colleague_id = work["colleague"]["id"]

    archived = client.post(
        f"/api/v1/participants/{pid}/archive",
        headers={"X-CSRF-Token": csrf},
    )
    assert archived.status_code == 200, archived.text
    revoked = _query(
        client.app, "SELECT revoked_at FROM api_token WHERE id = :t", {"t": token_id}
    )
    assert revoked[0][0] is not None
    for url in (
        f"/api/v1/harness/assignments/{aid}",
        f"/api/v1/harness/assignments/{aid}/status",
    ):
        refused = client.get(url, headers={"Authorization": f"Bearer {tok}"})
        assert refused.status_code == 403, refused.text
        assert refused.json()["reason_code"] == "token_revoked"

    restored = client.patch(
        f"/api/v1/participants/{pid}",
        json={"archived": False},
        headers={"X-CSRF-Token": csrf},
    )
    assert restored.status_code == 200, restored.text
    assert client.get(f"/api/v1/colleagues/{colleague_id}").json()["colleague"][
        "status"
    ] == "active"
    revoked_after = _query(
        client.app, "SELECT revoked_at FROM api_token WHERE id = :t", {"t": token_id}
    )
    assert revoked_after[0][0] is not None
    for url in (
        f"/api/v1/harness/assignments/{aid}",
        f"/api/v1/harness/assignments/{aid}/status",
    ):
        refused = client.get(url, headers={"Authorization": f"Bearer {tok}"})
        assert refused.status_code == 403, refused.text
        assert refused.json()["reason_code"] == "token_revoked"
    assert _assignment_row(client, task_id)[3] is not None  # released_at
    task_after = client.get(f"/api/v1/tasks/{task_id}").json()["task"]
    assert task_after["state"] == "planned"


def test_patch_participant_archived_true_revokes_assignment_tokens(client):
    csrf, _ = _bootstrap(client)
    work = _claimed_work(client, csrf, handle="parch2")
    pid = work["participant_id"]
    aid = work["assignment_id"]
    tok = work["raw_token"]
    token_id = work["token"]["token"]["id"]

    archived = client.patch(
        f"/api/v1/participants/{pid}",
        json={"archived": True},
        headers={"X-CSRF-Token": csrf},
    )
    assert archived.status_code == 200, archived.text
    revoked = _query(
        client.app, "SELECT revoked_at FROM api_token WHERE id = :t", {"t": token_id}
    )
    assert revoked[0][0] is not None
    for url in (
        f"/api/v1/harness/assignments/{aid}",
        f"/api/v1/harness/assignments/{aid}/status",
    ):
        refused = client.get(url, headers={"Authorization": f"Bearer {tok}"})
        assert refused.status_code == 403, refused.text
        assert refused.json()["reason_code"] == "token_revoked"

    restored = client.patch(
        f"/api/v1/participants/{pid}",
        json={"archived": False},
        headers={"X-CSRF-Token": csrf},
    )
    assert restored.status_code == 200, restored.text
    for url in (
        f"/api/v1/harness/assignments/{aid}",
        f"/api/v1/harness/assignments/{aid}/status",
    ):
        refused = client.get(url, headers={"Authorization": f"Bearer {tok}"})
        assert refused.status_code == 403, refused.text
        assert refused.json()["reason_code"] == "token_revoked"


def test_project_owner_uses_colleague_catalog_without_instance_admin(client):
    """Project owner assembles team from colleague catalog without instance-admin rights."""
    csrf, owner_id = _bootstrap(client)
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])
    active = _create_colleague(client, csrf, kind="internal", config_id=config["id"], persona="You are Alice.", handle="alice", name="Alice")
    disabled = _create_colleague(client, csrf, kind="external", handle="oldie")
    _lifecycle(client, csrf, disabled["id"], "disable")
    human_id = _create_participant(client, csrf, handle="pmm", email="pm@example.com", password="pm long password")
    pm_csrf = _login(client, email="pm@example.com", password="pm long password")
    project = _create_project(client, pm_csrf, slug="pm-proj")
    assert client.get("/api/v1/participants").status_code == 403
    resp = client.get(f"/api/v1/projects/{project['id']}/colleague-catalog")
    assert resp.status_code == 200, resp.text
    entries = resp.json()["colleagues"]
    by_handle = {e["handle"]: e for e in entries}
    assert by_handle["alice"]["participant_id"] == active["participant_id"]
    assert by_handle["oldie"]["status"] == "disabled"
    assert "pmm" not in by_handle and OWNER_HANDLE not in by_handle
    for e in entries:
        assert "persona_text" not in e and "model_config_id" not in e
    add_resp = _add_member(client, pm_csrf, project_id=project["id"], participant_id=active["participant_id"])
    assert add_resp.status_code == 201, add_resp.text
    add_resp2 = _add_member(client, pm_csrf, project_id=project["id"], participant_id=disabled["participant_id"])
    assert add_resp2.status_code == 409, add_resp2.text
    del_resp = client.delete(f"/api/v1/projects/{project['id']}/members/{active['participant_id']}", headers={"X-CSRF-Token": pm_csrf})
    assert del_resp.status_code == 200, del_resp.text
    readd = _add_member(client, pm_csrf, project_id=project["id"], participant_id=active["participant_id"])
    assert readd.status_code == 201, readd.text


def test_regular_member_cannot_read_project_colleague_catalog(client):
    """Regular project member cannot read the colleague catalog."""
    csrf, owner_id = _bootstrap(client)
    _create_colleague(client, csrf, kind="external", handle="worker")
    member_id = _create_participant(client, csrf, handle="mem", email="mem@example.com", password="member long password")
    project = _create_project(client, csrf, slug="mem-proj")
    add_resp = _add_member(client, csrf, project_id=project["id"], participant_id=member_id)
    assert add_resp.status_code == 201, add_resp.text
    mem_csrf = _login(client, email="mem@example.com", password="member long password")
    resp = client.get(f"/api/v1/projects/{project['id']}/colleague-catalog")
    assert resp.status_code == 403, resp.text
