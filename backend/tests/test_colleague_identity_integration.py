"""Integration tests for colleague identity (ТЗ-03 CL-08).

Covers the single system secretary rule, permanent identity with mutable
model configuration (ADR-050), snapshot pinning across active-revision
switches and per-revision attribution in the run journal. Requires a real
PostgreSQL (``APPTREK_IT=1``); the provider is a local ``httpx.MockTransport``
so no network is used.
"""

import json
import pathlib
import uuid

import httpx
import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import sessionmaker

from app import worker
from app.config import Settings
from app.main import create_app
from app.services import colleague_runtime
from app.services import gateway as gateway_service

BACKEND_DIR = pathlib.Path(__file__).resolve().parents[1]

pytestmark = pytest.mark.integration

OWNER_EMAIL = "owner@example.com"
OWNER_PASSWORD = "correct horse battery staple"
OWNER_HANDLE = "owner"

FAKE_BASE_URL = "http://127.0.0.1:9999/v1"
MODEL_A = "model-a"
MODEL_B = "model-b"
SECRET_PERSONA = "Даша: секретный внутренний текст персоны"


class ScriptedGateway:
    """Queue-driven OpenAI-compatible stand-in with a per-call hook."""

    def __init__(self) -> None:
        self.calls: list[dict] = []
        self.queue: list[dict] = []
        self.after_call = None

    def handler(self, request: httpx.Request) -> httpx.Response:
        payload = json.loads(request.content)
        self.calls.append(payload)
        if self.after_call is not None:
            self.after_call(len(self.calls))
        item = self.queue.pop(0) if self.queue else {"content": "hello!"}
        message: dict = {"role": "assistant"}
        if item.get("content") is not None:
            message["content"] = item["content"]
        if item.get("tool_calls"):
            message["tool_calls"] = item["tool_calls"]
        return httpx.Response(
            200,
            json={
                "model": payload.get("model"),
                "choices": [{"message": message}],
                "usage": {"prompt_tokens": 11, "completion_tokens": 5},
            },
        )


def _tool(name: str, arguments: dict, call_id: str = "call_1") -> dict:
    return {
        "id": call_id,
        "type": "function",
        "function": {"name": name, "arguments": json.dumps(arguments)},
    }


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
                    "login_attempt, login_challenge, totp_backup_code, "
                    "api_token, session, invitation, membership, "
                    "human_account, ai_profile, task_vote, decision, proposal, "
                    "message_revision, message, discussion, instance_settings, "
                    "task_event, evidence, approval, review, submission, run, "
                    "assignment, spec_revision, task, project_policy, "
                    "repository_metadata, model_budget, model_run, "
                    "colleague_tool_call, context_manifest, task_proposal, "
                    "colleague_run, document_revision, document, "
                    "colleague_revision, colleague, model_config, "
                    "model_provider, participant, project "
                    "RESTART IDENTITY CASCADE"
                )
            )
    finally:
        engine.dispose()
    yield


@pytest.fixture
def gateway() -> ScriptedGateway:
    return ScriptedGateway()


@pytest.fixture
def settings(postgres_url: str) -> Settings:
    return Settings(
        database_url=postgres_url,
        app_secret_key="unit-test-secret-key-for-colleague-identity",
        session_cookie_secure=False,
        trust_forwarded_for=True,
        argon2_time_cost=2,
        argon2_memory_cost=16384,
        argon2_parallelism=2,
        gateway_egress_allowlist="127.0.0.1:9999",
        worker_poll_interval_seconds=0.05,
    )


@pytest.fixture
def app(settings: Settings, gateway: ScriptedGateway):
    application = create_app(settings)
    application.state.gateway_transport = httpx.MockTransport(gateway.handler)
    return application


@pytest.fixture
def client(app):
    with TestClient(app) as test_client:
        yield test_client


@pytest.fixture
def engine(postgres_url: str):
    db_engine = create_engine(postgres_url)
    yield db_engine
    db_engine.dispose()


@pytest.fixture
def session_factory(engine):
    return sessionmaker(bind=engine, expire_on_commit=False)


@pytest.fixture
def csrf_and_owner(client):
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
    login = client.post(
        "/api/v1/auth/login",
        json={"email": OWNER_EMAIL, "password": OWNER_PASSWORD},
    )
    assert login.status_code == 200, login.text
    return login.json()["csrf_token"], response.json()["participant"]["id"]


def _create_provider(client: TestClient, csrf: str) -> dict:
    response = client.post(
        "/api/v1/model-providers",
        json={"name": "Local", "base_url": FAKE_BASE_URL},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["provider"]


def _create_config(
    client: TestClient, csrf: str, provider_id: str, model_id: str
) -> dict:
    response = client.post(
        "/api/v1/model-configs",
        json={
            "provider_id": provider_id,
            "model_id": model_id,
            "display_name": model_id,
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
    config_id: str,
    *,
    name: str = "Alice",
    handle: str = "alice",
    is_system_secretary: bool = False,
    persona_text: str = "You are Alice, a careful engineer.",
) -> httpx.Response:
    body: dict = {
        "name": name,
        "handle": handle,
        "persona_text": persona_text,
        "model_config_id": config_id,
    }
    if is_system_secretary:
        body["is_system_secretary"] = True
    return client.post(
        "/api/v1/colleagues",
        json=body,
        headers={"X-CSRF-Token": csrf},
    )


def _create_dasha(client: TestClient, csrf: str, config_id: str) -> dict:
    response = _create_colleague(
        client,
        csrf,
        config_id,
        name="Даша",
        handle="dasha",
        is_system_secretary=True,
        persona_text=SECRET_PERSONA,
    )
    assert response.status_code == 201, response.text
    return response.json()["colleague"]


def _append_revision(
    client: TestClient, csrf: str, colleague_id: str, config_id: str
) -> dict:
    response = client.post(
        f"/api/v1/colleagues/{colleague_id}/revisions",
        json={
            "persona_text": "You are Alice v2, on a new model.",
            "model_config_id": config_id,
            "temperature": 0.4,
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["revision"]


def _complete(client: TestClient, csrf: str, colleague_id: str) -> dict:
    response = client.post(
        f"/api/v1/colleagues/{colleague_id}/complete",
        json={
            "purpose": "chat",
            "messages": [{"role": "user", "content": "hi"}],
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 200, response.text
    return response.json()


def _audit_rows(engine, action: str | None = None) -> list[dict]:
    query = (
        "SELECT action, result, target_type, target_id, details "
        "FROM audit_event"
    )
    if action is not None:
        query += f" WHERE action = '{action}'"
    query += " ORDER BY occurred_at, id"
    with engine.begin() as connection:
        rows = connection.execute(text(query)).mappings().all()
    return [dict(row) for row in rows]


# --- 1. Единственная системная Даша ---------------------------------------


def test_second_system_secretary_is_rejected(client, csrf_and_owner, engine):
    csrf, _ = csrf_and_owner
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"], MODEL_A)
    dasha = _create_dasha(client, csrf, config["id"])

    response = _create_colleague(
        client,
        csrf,
        config["id"],
        name="Даша-дубль",
        handle="dasha2",
        is_system_secretary=True,
        persona_text="Another secretary.",
    )
    assert response.status_code == 409, response.text
    assert response.json()["reason_code"] == "system_secretary_exists"

    colleagues = client.get("/api/v1/colleagues").json()["colleagues"]
    assert [c["id"] for c in colleagues] == [dasha["id"]]


def test_system_secretary_requires_successor_and_blocks_second(
    client, csrf_and_owner
):
    """A disabled Dasha keeps the seat: the system status stays unique.

    Re-enabling is not part of the API; the unique rule deliberately ignores
    status so a disabled secretary cannot be silently replaced.
    """

    csrf, _ = csrf_and_owner
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"], MODEL_A)
    dasha = _create_dasha(client, csrf, config["id"])
    disabled = client.post(
        f"/api/v1/colleagues/{dasha['id']}/disable",
        headers={"X-CSRF-Token": csrf},
    )
    assert disabled.status_code == 409, disabled.text
    assert disabled.json()["reason_code"] == "transfer_secretary_first"

    response = _create_colleague(
        client,
        csrf,
        config["id"],
        name="Даша-дубль",
        handle="dasha2",
        is_system_secretary=True,
        persona_text="Another secretary.",
    )
    assert response.status_code == 409, response.text
    assert response.json()["reason_code"] == "system_secretary_exists"


def test_regular_colleagues_are_created_without_global_role(client, csrf_and_owner):
    csrf, _ = csrf_and_owner
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"], MODEL_A)

    handles = [("Bob", "bob"), ("Carol", "carol"),
               ("Dave", "dave"), ("Eve", "eve")]
    for name, handle in handles:
        response = _create_colleague(
            client,
            csrf,
            config["id"],
            name=name,
            handle=handle,
            persona_text=f"You are {name}.",
        )
        assert response.status_code == 201, response.text
        colleague = response.json()["colleague"]
        assert colleague["is_system_secretary"] is False
        assert "role" not in colleague

    # The removed global working role is not accepted by the API anymore.
    legacy = client.post(
        "/api/v1/colleagues",
        json={
            "name": "Frank",
            "handle": "frank",
            "role": "developer",
            "persona_text": "You are Frank.",
            "model_config_id": config["id"],
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert legacy.status_code == 422


def test_database_rejects_concurrent_second_secretary(engine):
    """The partial unique index is the race safety net for parallel requests."""

    with engine.begin() as connection:
        owner = connection.execute(
            text(
                "INSERT INTO participant (id, handle, kind, display_name) "
                "VALUES (gen_random_uuid(), 'seed-owner', 'human', 'Owner') "
                "RETURNING id"
            )
        ).scalar_one()
        provider = connection.execute(
            text(
                "INSERT INTO model_provider (id, name, kind, base_url, "
                "created_by) VALUES (gen_random_uuid(), 'Seed', "
                "'openai_compatible', 'https://example.invalid/v1', :owner) "
                "RETURNING id"
            ),
            {"owner": owner},
        ).scalar_one()
        config = connection.execute(
            text(
                "INSERT INTO model_config (id, provider_id, model_id, "
                "display_name) VALUES (gen_random_uuid(), :provider, "
                "'m', 'm') RETURNING id"
            ),
            {"provider": provider},
        ).scalar_one()
        colleague = connection.execute(
            text(
                "INSERT INTO colleague (id, name, handle, is_system_secretary, created_by) "
                "VALUES (gen_random_uuid(), 'Даша', 'dasha-seed', "
                "true, :owner) RETURNING id"
            ),
            {"owner": owner},
        ).scalar_one()
        connection.execute(
            text(
                "INSERT INTO colleague_revision (id, colleague_id, "
                "revision_number, persona_text, model_config_id, created_by) "
                "VALUES (gen_random_uuid(), :colleague, 1, 'p', :config, "
                ":owner)"
            ),
            {"colleague": colleague, "config": config, "owner": owner},
        )

        with pytest.raises(DBAPIError):
            connection.execute(
                text(
                    "INSERT INTO colleague (id, name, handle, is_system_secretary, "
                    "created_by) VALUES (gen_random_uuid(), 'Дубль', "
                    "'dasha-dup', true, :owner)"
                ),
                {"owner": owner},
            )


# --- 2. Постоянная личность, изменяемая модель (ADR-050) -------------------


def test_identity_is_permanent_across_model_switch(client, csrf_and_owner):
    csrf, _ = csrf_and_owner
    provider = _create_provider(client, csrf)
    config_a = _create_config(client, csrf, provider["id"], MODEL_A)
    config_b = _create_config(client, csrf, provider["id"], MODEL_B)
    colleague = _create_dasha(client, csrf, config_a["id"])

    revision = _append_revision(client, csrf, colleague["id"], config_b["id"])
    assert revision["revision_number"] == 2
    assert revision["model_config_id"] == config_b["id"]
    assert revision["temperature"] == "0.4"
    assert revision["max_tokens"] is None

    current = client.get(f"/api/v1/colleagues/{colleague['id']}").json()[
        "colleague"
    ]
    assert current["id"] == colleague["id"]
    assert current["handle"] == colleague["handle"]
    assert current["name"] == colleague["name"]
    assert current["is_system_secretary"] == colleague["is_system_secretary"]
    assert current["revision"]["id"] == revision["id"]

    revisions = client.get(
        f"/api/v1/colleagues/{colleague['id']}/revisions"
    ).json()["revisions"]
    assert [r["revision_number"] for r in revisions] == [2, 1]
    first = revisions[1]
    assert first["model_config_id"] == config_a["id"]
    assert first["persona_text"] == SECRET_PERSONA
    assert first["temperature"] == "0.700"
    assert first["max_tokens"] is None
    assert revisions[0]["persona_text"] != SECRET_PERSONA


# --- 3. Скрытый fallback запрещён ------------------------------------------


def test_run_stays_on_pinned_revision_after_active_revision_switch(
    client, csrf_and_owner, settings, session_factory, engine
):
    csrf, _ = csrf_and_owner
    provider = _create_provider(client, csrf)
    config_a = _create_config(client, csrf, provider["id"], MODEL_A)
    config_b = _create_config(client, csrf, provider["id"], MODEL_B)
    colleague = _create_dasha(client, csrf, config_a["id"])
    first_revision_id = colleague["revision"]["id"]

    snapshot = {
        "revision_id": first_revision_id,
        "model_config_id": config_a["id"],
        "provider_id": provider["id"],
        "requested_model_id": MODEL_A,
        "params": {"temperature": 0.7, "max_tokens": None,
                   "context_window": 8192},
    }

    _append_revision(client, csrf, colleague["id"], config_b["id"])

    with session_factory() as db:
        result = gateway_service.complete(
            db,
            settings=settings,
            actor_id=None,
            colleague_id=uuid.UUID(colleague["id"]),
            project_id=None,
            purpose="chat",
            messages=[{"role": "user", "content": "hi"}],
            transport=httpx.MockTransport(
                lambda request: httpx.Response(
                    200,
                    json={
                        "model": MODEL_A,
                        "choices": [
                            {"message": {"role": "assistant", "content": "x"}}
                        ],
                        "usage": {"prompt_tokens": 1, "completion_tokens": 1},
                    },
                )
            ),
            snapshot=snapshot,
        )
    run = result["run"]
    assert run.requested_model_id == MODEL_A
    assert str(run.config_revision_id) == first_revision_id

    journal = client.get(
        f"/api/v1/model-runs?colleague_id={colleague['id']}"
    ).json()["runs"]
    assert journal[0]["requested_model_id"] == MODEL_A
    assert journal[0]["config_revision_id"] == first_revision_id


def test_new_runs_pick_up_the_switched_revision_and_journal_separates_models(
    client, csrf_and_owner, gateway
):
    """Runs after the switch are attributed to the new revision, and the
    journal keeps both configurations apart (per-config statistics input)."""

    csrf, _ = csrf_and_owner
    provider = _create_provider(client, csrf)
    config_a = _create_config(client, csrf, provider["id"], MODEL_A)
    config_b = _create_config(client, csrf, provider["id"], MODEL_B)
    colleague = _create_dasha(client, csrf, config_a["id"])
    first_revision_id = colleague["revision"]["id"]

    _complete(client, csrf, colleague["id"])
    _append_revision(client, csrf, colleague["id"], config_b["id"])
    second = _complete(client, csrf, colleague["id"])

    journal = client.get(
        f"/api/v1/model-runs?colleague_id={colleague['id']}"
    ).json()["runs"]
    assert [r["requested_model_id"] for r in journal] == [MODEL_B, MODEL_A]
    assert journal[0]["config_revision_id"] != first_revision_id
    assert journal[1]["config_revision_id"] == first_revision_id
    assert {call["model"] for call in gateway.calls} == {MODEL_A, MODEL_B}


def test_mid_run_revision_switch_does_not_move_the_run(
    client,
    csrf_and_owner,
    session_factory,
    settings,
    gateway,
    engine,
):
    """Appending a new active revision between the steps of a running turn
    must not move the run: it stays pinned to its own revision snapshot."""

    csrf, _ = csrf_and_owner
    provider = _create_provider(client, csrf)
    config_a = _create_config(client, csrf, provider["id"], MODEL_A)
    config_b = _create_config(client, csrf, provider["id"], MODEL_B)
    colleague = _create_dasha(client, csrf, config_a["id"])
    first_revision_id = colleague["revision"]["id"]

    project = client.post(
        "/api/v1/projects",
        json={"slug": "alpha", "name": "Alpha"},
        headers={"X-CSRF-Token": csrf},
    ).json()["project"]
    discussion = client.post(
        f"/api/v1/projects/{project['id']}/discussions",
        json={"title": "Design"},
        headers={"X-CSRF-Token": csrf},
    ).json()["discussion"]

    def append_revision_after_first_call(_calls: int) -> None:
        if len(gateway.calls) != 1:
            return
        with engine.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO colleague_revision (id, colleague_id, "
                    "revision_number, persona_text, model_config_id, "
                    "created_by) "
                    "SELECT gen_random_uuid(), :colleague, 2, 'v2 persona', "
                    ":config, created_by FROM colleague WHERE id = :colleague"
                ),
                {
                    "colleague": uuid.UUID(colleague["id"]),
                    "config": uuid.UUID(config_b["id"]),
                },
            )

    gateway.after_call = append_revision_after_first_call
    gateway.queue = [
        {"tool_calls": [_tool("list_tasks", {})]},
        {"content": "Готово."},
    ]

    version = client.get(
        f"/api/v1/discussions/{discussion['id']}"
    ).json()["discussion"]["version"]
    message = client.post(
        f"/api/v1/discussions/{discussion['id']}/messages",
        json={"expected_version": version, "body": "@dasha ответь"},
        headers={"X-CSRF-Token": csrf},
    )
    assert message.status_code == 201, message.text

    colleague_runtime.set_transport_override(
        httpx.MockTransport(gateway.handler)
    )
    try:
        worker.run_once(
            session_factory, settings=settings, worker_id="worker-test"
        )
    finally:
        colleague_runtime.set_transport_override(None)

    runs = client.get(
        f"/api/v1/discussions/{discussion['id']}/runs"
    ).json()["runs"]
    assert len(runs) == 1
    run = runs[0]
    assert run["status"] == "completed"
    assert run["revision_id"] == first_revision_id
    assert run["model_config_id"] == config_a["id"]
    assert run["requested_model_id"] == MODEL_A

    detail = client.get(f"/api/v1/runs/{run['id']}").json()
    assert detail["manifest"]["colleague_revision_id"] == first_revision_id
    assert detail["manifest"]["model_config_id"] == config_a["id"]
    for manifest in detail["manifests"]:
        assert manifest["colleague_revision_id"] == first_revision_id

    model_runs = client.get(
        f"/api/v1/model-runs?colleague_id={colleague['id']}"
    ).json()["runs"]
    assert len(model_runs) == 2
    for model_run in model_runs:
        assert model_run["config_revision_id"] == first_revision_id
        assert model_run["requested_model_id"] == MODEL_A
    assert {call["model"] for call in gateway.calls} == {MODEL_A}


# --- 5. Аудит изменений -----------------------------------------------------


def test_colleague_and_revision_creates_are_audited_without_secrets(
    client, csrf_and_owner, engine
):
    csrf, _ = csrf_and_owner
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"], MODEL_A)
    dasha = _create_dasha(client, csrf, config["id"])
    _append_revision(client, csrf, dasha["id"], config["id"])

    events = _audit_rows(engine)
    create = [e for e in events if e["action"] == "colleague.create"]
    assert [e["result"] for e in create] == ["allow"]
    revision = [e for e in events if e["action"] == "colleague.revision.create"]
    assert [e["result"] for e in revision] == ["allow"]
    assert revision[0]["details"]["revision_number"] == 2

    as_text = json.dumps(events)
    assert SECRET_PERSONA not in as_text
    assert "api_key" not in as_text


def test_second_secretary_denial_is_audited(client, csrf_and_owner, engine):
    csrf, _ = csrf_and_owner
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"], MODEL_A)
    _create_dasha(client, csrf, config["id"])

    denied = _create_colleague(
        client,
        csrf,
        config["id"],
        name="Даша-дубль",
        handle="dasha2",
        is_system_secretary=True,
        persona_text="Another secretary.",
    )
    assert denied.status_code == 409, denied.text

    deny_events = [
        e for e in _audit_rows(engine, "colleague.create")
        if e["result"] == "deny"
    ]
    assert len(deny_events) == 1
    assert deny_events[0]["details"]["reason_code"] == "system_secretary_exists"
    assert deny_events[0]["target_type"] == "colleague"
    assert "Another secretary." not in json.dumps(deny_events)


def test_transfer_and_rename(client, csrf_and_owner):
    csrf, _ = csrf_and_owner
    headers = {"X-CSRF-Token":csrf}
    config = _create_config(client, csrf, _create_provider(client, csrf)["id"], MODEL_A)
    old = _create_dasha(client, csrf, config["id"])
    other = _create_colleague(client, csrf, config["id"], name="Peer", handle="peer",
                              persona_text="custom").json()["colleague"]
    path = "/api/v1/roles/secretary"
    body = {"previous":old["id"], "version":old["seat_version"], "candidate":other["id"]}
    result = client.put(path, headers=headers, json=body)
    assert result.status_code == 200, result.text
    assert result.json()["colleague"]["is_system_secretary"] is True
    assert client.get(f"/api/v1/colleagues/{old['id']}").json()["colleague"][
        "is_system_secretary"
    ] is False
    assert client.put(path, headers=headers, json=body).status_code == 409
    identity = "/api/v1/colleagues/"+old["id"]+"/identity"
    updated = client.put(identity, headers=headers, json={"previous":"dasha","handle":"masha","name":"Masha"})
    assert updated.status_code == 200, updated.text
    assert updated.json()["colleague"]["id"] == old["id"]
    assert client.put(identity.replace(old["id"],other["id"]),headers=headers,
                      json={"previous":"peer","handle":"dasha","name":"Dasha"}).status_code == 409


def test_migration_0042_keeps_secretary_seat_and_project_assignments(engine):
    """Migration 0042 drops the working role, keeps the system secretary seat
    and touches no project memberships or task assignments."""
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    command.downgrade(config, "0041_management_task_batch")
    try:
        with engine.begin() as connection:
            owner = connection.execute(
                text(
                    "INSERT INTO participant (id, handle, kind, display_name) "
                    "VALUES (gen_random_uuid(), 'mig-owner', 'human', 'Owner') "
                    "RETURNING id"
                )
            ).scalar_one()
            ai = connection.execute(
                text(
                    "INSERT INTO participant (id, handle, kind, display_name) "
                    "VALUES (gen_random_uuid(), 'mig-ai', 'ai', 'Alice') "
                    "RETURNING id"
                )
            ).scalar_one()
            secretary = connection.execute(
                text(
                    "INSERT INTO colleague (id, name, handle, role, created_by) "
                    "VALUES (gen_random_uuid(), 'Даша', 'mig-dasha', "
                    "'system_secretary', :owner) RETURNING id"
                ),
                {"owner": owner},
            ).scalar_one()
            worker = connection.execute(
                text(
                    "INSERT INTO colleague (id, name, handle, role, created_by, "
                    "participant_id) VALUES (gen_random_uuid(), 'Alice', "
                    "'mig-alice', 'reviewer', :owner, :ai) RETURNING id"
                ),
                {"owner": owner, "ai": ai},
            ).scalar_one()
            project = connection.execute(
                text(
                    "INSERT INTO project (id, slug, name, owner_participant_id) "
                    "VALUES (gen_random_uuid(), 'mig-project', 'Mig', :owner) "
                    "RETURNING id"
                ),
                {"owner": owner},
            ).scalar_one()
            connection.execute(
                text(
                    "INSERT INTO membership (id, participant_id, scope_kind, "
                    "scope_id, role) VALUES (gen_random_uuid(), :ai, "
                    "'project', :project, 'member')"
                ),
                {"ai": ai, "project": project},
            )
            task = connection.execute(
                text(
                    "INSERT INTO task (id, project_id, number, title, state, "
                    "created_by) VALUES (gen_random_uuid(), :project, 1, "
                    "'Task', 'planned', :owner) RETURNING id"
                ),
                {"project": project, "owner": owner},
            ).scalar_one()
            assignment = connection.execute(
                text(
                    "INSERT INTO assignment (id, task_id, participant_id, role, "
                    "assigned_by) VALUES (gen_random_uuid(), :task, :ai, "
                    "'coder', :owner) RETURNING id"
                ),
                {"task": task, "ai": ai, "owner": owner},
            ).scalar_one()

        command.upgrade(config, "head")
        with engine.begin() as connection:
            columns = {
                row[0]
                for row in connection.execute(
                    text(
                        "SELECT column_name FROM information_schema.columns "
                        "WHERE table_name = 'colleague'"
                    )
                )
            }
            assert "role" not in columns
            assert "prior_role" not in columns
            rows = dict(
                connection.execute(
                    text("SELECT handle, is_system_secretary FROM colleague")
                ).all()
            )
            assert rows == {"mig-dasha": True, "mig-alice": False}
            assert connection.execute(
                text(
                    "SELECT count(*) FROM membership WHERE participant_id = :ai "
                    "AND role = 'member'"
                ),
                {"ai": ai},
            ).scalar() == 1
            assert connection.execute(
                text(
                    "SELECT count(*) FROM assignment WHERE id = :assignment "
                    "AND participant_id = :ai AND role = 'coder' "
                    "AND released_at IS NULL"
                ),
                {"assignment": assignment, "ai": ai},
            ).scalar() == 1
            assert connection.execute(
                text("SELECT count(*) FROM task WHERE id = :task"),
                {"task": task},
            ).scalar() == 1

        # Downgrade restores the dropped column for older application builds;
        # the secretary seat maps back to system_secretary.
        command.downgrade(config, "0041_management_task_batch")
        with engine.begin() as connection:
            roles = dict(
                connection.execute(text("SELECT handle, role FROM colleague")).all()
            )
            assert roles == {"mig-dasha": "system_secretary", "mig-alice": "developer"}
            assert connection.execute(
                text("SELECT count(*) FROM assignment WHERE id = :assignment"),
                {"assignment": assignment},
            ).scalar() == 1
        assert secretary and worker and project
    finally:
        command.upgrade(config, "head")
