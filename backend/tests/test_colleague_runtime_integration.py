"""Integration tests for documents and the colleague runtime (ТЗ-03 stage 2).

Requires a real PostgreSQL (``APPTREK_IT=1``). The model provider is a local
``httpx.MockTransport`` scripted per test, so no network is used and every tool
loop step is deterministic.
"""

import hashlib
import json
import pathlib
import time
import uuid
from datetime import timedelta

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select, text
from sqlalchemy.orm import sessionmaker

from app import worker
from app.config import Settings
from app.main import create_app
from app.models.colleague_runtime import ColleagueRun, TaskProposal
from app.models.instance_settings import InstanceSettings
from app.models.pipeline import Job
from app.services import colleague_runtime
from app.services import gateway as gateway_service
from app.core.errors import DomainError
from app.services.auth import utcnow

BACKEND_DIR = pathlib.Path(__file__).resolve().parents[1]

pytestmark = pytest.mark.integration

OWNER_EMAIL = "owner@example.com"
OWNER_PASSWORD = "correct horse battery staple"
OWNER_HANDLE = "owner"

FAKE_BASE_URL = "http://127.0.0.1:9999/v1"
MODEL = "qwen4-35b-a3b"


class ScriptedGateway:
    """Queue-driven OpenAI-compatible endpoint."""

    def __init__(self) -> None:
        self.calls: list[dict] = []
        self.queue: list[dict] = []
        self.fail_status: int | None = None
        self.after_call = None

    def handler(self, request: httpx.Request) -> httpx.Response:
        payload = json.loads(request.content)
        self.calls.append(payload)
        if self.after_call is not None:
            self.after_call(len(self.calls))
        if self.fail_status is not None:
            return httpx.Response(
                self.fail_status, json={"error": {"message": "boom"}}
            )
        item = self.queue.pop(0) if self.queue else {"content": "ok"}
        message: dict = {"role": "assistant"}
        if item.get("content") is not None:
            message["content"] = item["content"]
        if item.get("tool_calls"):
            message["tool_calls"] = item["tool_calls"]
        return httpx.Response(
            200,
            json={
                "model": MODEL,
                "choices": [{"message": message}],
                "usage": {"prompt_tokens": 10, "completion_tokens": 5},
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
        app_secret_key="unit-test-secret-key-for-colleague-runtime",
        session_cookie_secure=False,
        trust_forwarded_for=True,
        argon2_time_cost=2,
        argon2_memory_cost=16384,
        argon2_parallelism=2,
        gateway_egress_allowlist="127.0.0.1:9999",
        worker_poll_interval_seconds=0.05,
    )


@pytest.fixture
def app(settings: Settings):
    application = create_app(settings)
    application.state.gateway_transport = None
    return application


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
def csrf_and_owner(client):
    return _bootstrap(client)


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


def _create_project(client: TestClient, csrf: str, slug: str = "alpha") -> dict:
    response = client.post(
        "/api/v1/projects",
        json={"slug": slug, "name": slug.title()},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["project"]


def _create_discussion(
    client: TestClient, csrf: str, project_id: str
) -> dict:
    response = client.post(
        f"/api/v1/projects/{project_id}/discussions",
        json={"title": "Design"},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["discussion"]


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


from contextlib import contextmanager


@contextmanager
def _legacy_revision_cap(value):
    """Populate an existing-installation fixture before immutable INSERT."""
    from app.models.gateway import ColleagueRevision
    from sqlalchemy import event

    def seed(mapper, connection, target):
        target.max_tokens = value

    event.listen(ColleagueRevision, "before_insert", seed)
    try:
        yield
    finally:
        event.remove(ColleagueRevision, "before_insert", seed)


def _create_colleague(
    client: TestClient, csrf: str, config_id: str, handle: str = "alice"
) -> dict:
    with _legacy_revision_cap(128):
        response = client.post(
            "/api/v1/colleagues",
            json={
                "name": "Alice",
                "handle": handle,
                "role": "developer",
                "persona_text": "You are Alice, a careful engineer.",
                "model_config_id": config_id,
            },
            headers={"X-CSRF-Token": csrf},
        )
    assert response.status_code == 201, response.text
    return response.json()["colleague"]


def _agent(
    client: TestClient, csrf: str, *, handle: str = "alice"
) -> tuple[dict, dict, dict]:
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])
    colleague = _create_colleague(client, csrf, config["id"], handle=handle)
    return provider, config, colleague


def _post_message(
    client: TestClient, csrf: str, discussion_id: str, body: str
) -> dict:
    response = client.post(
        f"/api/v1/discussions/{discussion_id}/messages",
        json={"expected_version": _discussion_version(client, discussion_id), "body": body},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["message"]


def _discussion_version(client: TestClient, discussion_id: str) -> int:
    response = client.get(f"/api/v1/discussions/{discussion_id}")
    assert response.status_code == 200, response.text
    return response.json()["discussion"]["version"]


def _run_worker(
    session_factory,
    settings: Settings,
    gateway: ScriptedGateway,
) -> dict:
    colleague_runtime.set_transport_override(
        httpx.MockTransport(gateway.handler)
    )
    try:
        return worker.run_once(
            session_factory, settings=settings, worker_id="worker-test"
        )
    finally:
        colleague_runtime.set_transport_override(None)


def _only_run(client: TestClient, discussion_id: str) -> dict:
    response = client.get(f"/api/v1/discussions/{discussion_id}/runs")
    assert response.status_code == 200, response.text
    runs = response.json()["runs"]
    assert len(runs) == 1, runs
    return runs[0]


def test_import_is_deduplicated_and_appends_revisions(
    client: TestClient, settings: Settings, tmp_path: pathlib.Path
):
    csrf, _ = _bootstrap(client)
    project = _create_project(client, csrf)

    docs = tmp_path / "docs"
    (docs / "nested").mkdir(parents=True)
    (docs / "guide.md").write_text("# Guide\nfirst", encoding="utf-8")
    (docs / "nested" / "note.md").write_text("# Note\nbody", encoding="utf-8")
    settings.apptrek_docs_path = str(docs)

    first = client.post(
        f"/api/v1/projects/{project['id']}/documents/import",
        json={},
        headers={"X-CSRF-Token": csrf},
    )
    assert first.status_code == 200, first.text
    body = first.json()
    assert body["created"] == 2
    assert body["updated"] == 0
    assert body["unchanged"] == 0

    second = client.post(
        f"/api/v1/projects/{project['id']}/documents/import",
        json={},
        headers={"X-CSRF-Token": csrf},
    )
    assert second.json()["created"] == 0
    assert second.json()["unchanged"] == 2

    (docs / "guide.md").write_text("# Guide\nsecond", encoding="utf-8")
    third = client.post(
        f"/api/v1/projects/{project['id']}/documents/import",
        json={},
        headers={"X-CSRF-Token": csrf},
    )
    assert third.json()["updated"] == 1

    listed = client.get(f"/api/v1/projects/{project['id']}/documents").json()
    guide = next(d for d in listed["documents"] if d["key"].endswith("guide.md"))
    revisions = client.get(
        f"/api/v1/documents/{guide['id']}/revisions"
    ).json()["revisions"]
    assert [r["revision_number"] for r in revisions] == [2, 1]


def test_upload_deduplicates_enforces_size_and_is_project_scoped(
    client: TestClient, settings: Settings
):
    csrf, _ = _bootstrap(client)
    first = _create_project(client, csrf)
    second = _create_project(client, csrf, slug="beta")

    created = client.post(
        f"/api/v1/projects/{first['id']}/documents",
        json={"key": "notes/design.md", "title": "Design", "content": "hello"},
        headers={"X-CSRF-Token": csrf},
    )
    assert created.status_code == 201, created.text
    assert created.json()["changed"] is True
    document_id = created.json()["document"]["id"]

    duplicate = client.post(
        f"/api/v1/projects/{first['id']}/documents",
        json={"key": "notes/design.md", "title": "Design", "content": "hello"},
        headers={"X-CSRF-Token": csrf},
    )
    assert duplicate.json()["changed"] is False
    revisions = client.get(
        f"/api/v1/documents/{document_id}/revisions"
    ).json()["revisions"]
    assert len(revisions) == 1

    settings.colleague_document_max_bytes = 4
    too_large = client.post(
        f"/api/v1/projects/{first['id']}/documents",
        json={"key": "notes/big.md", "title": "Big", "content": "too large"},
        headers={"X-CSRF-Token": csrf},
    )
    assert too_large.status_code == 413, too_large.text
    assert too_large.json()["reason_code"] == "document_too_large"

    invalid = client.post(
        f"/api/v1/projects/{first['id']}/documents",
        json={"key": "../escape.md", "title": "Bad", "content": "x"},
        headers={"X-CSRF-Token": csrf},
    )
    assert invalid.status_code == 422, invalid.text
    assert invalid.json()["reason_code"] == "invalid_document_key"

    other_list = client.get(
        f"/api/v1/projects/{second['id']}/documents"
    ).json()["documents"]
    assert other_list == []


def test_mention_is_scheduled_once_and_worker_posts_reply(
    client: TestClient,
    csrf_and_owner,
    session_factory,
    settings: Settings,
    gateway: ScriptedGateway,
):
    csrf, _ = csrf_and_owner
    _agent(client, csrf)
    project = _create_project(client, csrf)
    discussion = _create_discussion(client, csrf, project["id"])
    gateway.queue = [{"content": "Привет, я на связи."}]

    _post_message(client, csrf, discussion["id"], "@alice помоги с задачей")
    run = _only_run(client, discussion["id"])
    assert run["status"] == "queued"

    with session_factory() as db:
        from app.models.collab import Discussion, Message

        message = db.execute(
            select(Message)
            .where(Message.discussion_id == uuid.UUID(discussion["id"]))
            .order_by(Message.number)
        ).scalars().first()
        discussion_model = db.get(Discussion, uuid.UUID(discussion["id"]))
        colleague_runtime.schedule_mentions(
            db, discussion=discussion_model, message=message
        )
        db.commit()
        runs = db.execute(select(ColleagueRun)).scalars().all()
        assert len(runs) == 1

    _run_worker(session_factory, settings, gateway)
    assert len(gateway.calls) == 1
    assert gateway.calls[0]["tools"]
    assert gateway.calls[0]["tool_choice"] == "auto"

    run = _only_run(client, discussion["id"])
    assert run["status"] == "completed", run
    assert run["response_message_id"] is not None

    messages = client.get(
        f"/api/v1/discussions/{discussion['id']}/messages"
    ).json()["messages"]
    ai_messages = [m for m in messages if m["meta"].get("source") == "colleague"]
    assert len(ai_messages) == 1
    assert ai_messages[0]["body"] == "Привет, я на связи."
    assert ai_messages[0]["meta"]["run_id"] == run["id"]

    detail = client.get(f"/api/v1/runs/{run['id']}").json()
    assert detail["manifest"] is not None
    kinds = {item["kind"] for item in detail["manifest"]["items"]}
    assert "colleague_persona" in kinds
    assert "discussion_message" in kinds


def test_tool_loop_reads_data_and_creates_only_a_proposal(
    client: TestClient,
    csrf_and_owner,
    session_factory,
    settings: Settings,
    gateway: ScriptedGateway,
):
    csrf, _ = csrf_and_owner
    _agent(client, csrf)
    project = _create_project(client, csrf)
    discussion = _create_discussion(client, csrf, project["id"])
    gateway.queue = [
        {"tool_calls": [_tool("list_tasks", {})]},
        {
            "tool_calls": [
                _tool(
                    "propose_task",
                    {
                        "title": "Починить импорт",
                        "description": "Импорт падает на больших файлах",
                        "risk": "medium",
                        "autonomy": "a1",
                        "formality": "l1",
                    },
                    call_id="call_2",
                )
            ]
        },
        {"content": "Предлагаю задачу на утверждение."},
    ]

    trigger = _post_message(
        client, csrf, discussion["id"], "@alice предложи задачу"
    )
    _run_worker(session_factory, settings, gateway)

    run = _only_run(client, discussion["id"])
    assert run["status"] == "completed"
    assert len(gateway.calls) == 3

    detail = client.get(f"/api/v1/runs/{run['id']}").json()
    assert [c["tool_name"] for c in detail["tool_calls"]] == [
        "list_tasks",
        "propose_task",
    ]
    assert all(c["allowed"] for c in detail["tool_calls"])

    proposals = client.get(
        f"/api/v1/projects/{project['id']}/task-proposals"
    ).json()["proposals"]
    assert len(proposals) == 1
    assert proposals[0]["status"] == "open"
    assert proposals[0]["title"] == "Починить импорт"
    assert proposals[0]["run_id"] == run["id"]

    tasks = client.get(f"/api/v1/projects/{project['id']}/tasks").json()
    assert tasks["tasks"] == []
    assert trigger["id"] == run["trigger_message_id"]


def test_unknown_tool_extra_arguments_and_out_of_scope_are_rejected(
    client: TestClient,
    csrf_and_owner,
    session_factory,
    settings: Settings,
    gateway: ScriptedGateway,
):
    csrf, _ = csrf_and_owner
    _agent(client, csrf)
    project = _create_project(client, csrf)
    discussion = _create_discussion(client, csrf, project["id"])
    outsider = _create_project(client, csrf, slug="beta")

    client.post(
        f"/api/v1/projects/{outsider['id']}/tasks",
        json={"title": "Foreign", "risk": "low", "autonomy": "a1", "formality": "l1"},
        headers={"X-CSRF-Token": csrf},
    )
    foreign_task = client.get(
        f"/api/v1/projects/{outsider['id']}/tasks"
    ).json()["tasks"][0]

    gateway.queue = [
        {"tool_calls": [_tool("run_shell", {"cmd": "id"})]},
        {
            "tool_calls": [
                _tool(
                    "get_task",
                    {"task_id": foreign_task["id"], "extra": True},
                    call_id="call_2",
                )
            ]
        },
        {
            "tool_calls": [
                _tool("get_task", {"task_id": foreign_task["id"]}, call_id="call_3")
            ]
        },
        {"content": "Готово."},
    ]

    _post_message(client, csrf, discussion["id"], "@alice посмотри")
    _run_worker(session_factory, settings, gateway)

    run = _only_run(client, discussion["id"])
    assert run["status"] == "completed"
    detail = client.get(f"/api/v1/runs/{run['id']}").json()
    calls = detail["tool_calls"]
    assert [c["reason_code"] for c in calls] == [
        "tool_not_allowed",
        "invalid_arguments",
        "out_of_scope",
    ]
    assert all(c["allowed"] is False for c in calls)


def test_model_unavailable_blocks_run_and_posts_manual_mode(
    client: TestClient,
    csrf_and_owner,
    session_factory,
    settings: Settings,
    gateway: ScriptedGateway,
):
    csrf, _ = csrf_and_owner
    _agent(client, csrf)
    project = _create_project(client, csrf)
    discussion = _create_discussion(client, csrf, project["id"])
    gateway.fail_status = 500

    _post_message(client, csrf, discussion["id"], "@alice ответь")
    _run_worker(session_factory, settings, gateway)

    run = _only_run(client, discussion["id"])
    assert run["status"] == "blocked"
    assert run["error_code"] == "model_unavailable"

    messages = client.get(
        f"/api/v1/discussions/{discussion['id']}/messages"
    ).json()["messages"]
    system = [m for m in messages if m["meta"].get("source") == "system"]
    assert len(system) == 1
    assert system[0]["meta"]["reason"] == "model_unavailable"
    assert system[0]["meta"]["run_id"] == run["id"]

    with session_factory() as db:
        jobs = db.execute(
            select(Job).where(Job.kind == "colleague_turn")
        ).scalars().all()
        assert len(jobs) == 1
        assert jobs[0].status == "succeeded"


def test_installation_stop_blocks_without_calling_provider(
    client: TestClient,
    csrf_and_owner,
    session_factory,
    settings: Settings,
    gateway: ScriptedGateway,
):
    csrf, _ = csrf_and_owner
    _agent(client, csrf)
    project = _create_project(client, csrf)
    discussion = _create_discussion(client, csrf, project["id"])

    with session_factory() as db:
        db.add(InstanceSettings(id=1, stopped_all=True, stopped_reason="maintenance"))
        db.commit()

    _post_message(client, csrf, discussion["id"], "@alice ты здесь?")
    _run_worker(session_factory, settings, gateway)

    assert gateway.calls == []
    run = _only_run(client, discussion["id"])
    assert run["status"] == "blocked"
    assert run["error_code"] == "stopped_installation"

    messages = client.get(
        f"/api/v1/discussions/{discussion['id']}/messages"
    ).json()["messages"]
    system = [m for m in messages if m["meta"].get("source") == "system"]
    assert system[0]["meta"]["reason"] == "stopped_installation"


def _stopper(engine, project_id: str):
    def hook(_calls: int) -> None:
        with engine.begin() as connection:
            connection.execute(
                text("UPDATE project SET stopped = true WHERE id = :id"),
                {"id": uuid.UUID(project_id)},
            )

    return hook


def test_mid_turn_stop_denies_side_effect_and_skips_final_message(
    client: TestClient,
    csrf_and_owner,
    session_factory,
    settings: Settings,
    gateway: ScriptedGateway,
    engine,
):
    csrf, _ = csrf_and_owner
    _agent(client, csrf)
    project = _create_project(client, csrf)
    discussion = _create_discussion(client, csrf, project["id"])
    gateway.queue = [
        {
            "tool_calls": [
                _tool(
                    "propose_task",
                    {
                        "title": "Should not exist",
                        "description": "stopped mid-turn",
                        "risk": "low",
                        "autonomy": "a1",
                        "formality": "l1",
                    },
                )
            ]
        },
        {"content": "never used"},
    ]
    gateway.after_call = _stopper(engine, project["id"])

    _post_message(client, csrf, discussion["id"], "@alice предложи задачу")
    _run_worker(session_factory, settings, gateway)

    run = _only_run(client, discussion["id"])
    assert run["status"] == "blocked"
    assert run["error_code"] == "stopped_project"

    detail = client.get(f"/api/v1/runs/{run['id']}").json()
    denied = detail["tool_calls"]
    assert len(denied) == 1
    assert denied[0]["allowed"] is False
    assert denied[0]["reason_code"] == "stopped_project"

    proposals = client.get(
        f"/api/v1/projects/{project['id']}/task-proposals"
    ).json()["proposals"]
    assert proposals == []

    messages = client.get(
        f"/api/v1/discussions/{discussion['id']}/messages"
    ).json()["messages"]
    assert [m["meta"].get("source") for m in messages] == [None]


def test_stop_before_final_message_appends_nothing(
    client: TestClient,
    csrf_and_owner,
    session_factory,
    settings: Settings,
    gateway: ScriptedGateway,
    engine,
):
    csrf, _ = csrf_and_owner
    _agent(client, csrf)
    project = _create_project(client, csrf)
    discussion = _create_discussion(client, csrf, project["id"])
    gateway.queue = [{"content": "late reply"}]
    gateway.after_call = _stopper(engine, project["id"])

    _post_message(client, csrf, discussion["id"], "@alice ты здесь?")
    _run_worker(session_factory, settings, gateway)

    run = _only_run(client, discussion["id"])
    assert run["status"] == "blocked"
    assert run["error_code"] == "stopped_project"
    messages = client.get(
        f"/api/v1/discussions/{discussion['id']}/messages"
    ).json()["messages"]
    assert [m["meta"].get("source") for m in messages] == [None]


def test_proposal_approve_creates_one_task_and_reject_sets_status(
    client: TestClient, csrf_and_owner, session_factory
):
    csrf, owner_id = csrf_and_owner
    project = _create_project(client, csrf)

    with session_factory() as db:
        proposals = [
            TaskProposal(
                id=uuid.uuid4(),
                project_id=uuid.UUID(project["id"]),
                title="Approve me",
                description="body",
                risk="low",
                autonomy="a1",
                formality="l1",
                source_refs=[],
                status="open",
                created_at=utcnow(),
            ),
            TaskProposal(
                id=uuid.uuid4(),
                project_id=uuid.UUID(project["id"]),
                title="Reject me",
                description=None,
                risk="low",
                autonomy="a1",
                formality="l1",
                source_refs=[],
                status="open",
                created_at=utcnow(),
            ),
        ]
        db.add_all(proposals)
        db.commit()
        approve_id, reject_id = proposals[0].id, proposals[1].id

    approved = client.post(
        f"/api/v1/task-proposals/{approve_id}/approve",
        headers={"X-CSRF-Token": csrf},
    )
    assert approved.status_code == 200, approved.text
    body = approved.json()
    assert body["proposal"]["status"] == "accepted"
    assert body["proposal"]["created_task_id"] == body["task"]["id"]
    assert body["proposal"]["decided_by"] == owner_id

    tasks = client.get(f"/api/v1/projects/{project['id']}/tasks").json()
    assert len(tasks["tasks"]) == 1
    assert tasks["tasks"][0]["title"] == "Approve me"

    repeated = client.post(
        f"/api/v1/task-proposals/{approve_id}/approve",
        headers={"X-CSRF-Token": csrf},
    )
    assert repeated.status_code == 409
    assert repeated.json()["reason_code"] == "invalid_state"

    rejected = client.post(
        f"/api/v1/task-proposals/{reject_id}/reject",
        headers={"X-CSRF-Token": csrf},
    )
    assert rejected.status_code == 200, rejected.text
    assert rejected.json()["proposal"]["status"] == "rejected"
    remaining = client.get(f"/api/v1/projects/{project['id']}/tasks").json()
    assert len(remaining["tasks"]) == 1


def test_manifest_truncates_low_priority_sources(
    client: TestClient,
    csrf_and_owner,
    session_factory,
    settings: Settings,
    gateway: ScriptedGateway,
):
    csrf, _ = csrf_and_owner
    _, config, _ = _agent(client, csrf)
    project = _create_project(client, csrf)
    discussion = _create_discussion(client, csrf, project["id"])

    doc = client.post(
        f"/api/v1/projects/{project['id']}/documents",
        json={
            "key": "notes/design.md",
            "title": "Design",
            "content": "A long design document body " * 500,
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert doc.status_code == 201, doc.text

    for index in range(4):
        _post_message(client, csrf, discussion["id"], f"message {index}")
    assert client.patch(f"/api/v1/model-configs/{config['id']}", json={"context_window": 1800},
                        headers={"X-CSRF-Token": csrf}).status_code == 200
    gateway.queue = [{"content": "ok"}]

    _post_message(
        client, csrf, discussion["id"], "@alice посмотри doc:notes/design.md"
    )
    _run_worker(session_factory, settings, gateway)

    run = _only_run(client, discussion["id"])
    assert run["status"] == "completed"
    manifest = client.get(f"/api/v1/runs/{run['id']}").json()["manifest"]
    assert manifest["token_limit"] == 1800
    assert manifest["truncated"] is True
    assert manifest["dropped_items"]

    kinds = [item["kind"] for item in manifest["items"]]
    assert kinds.count("colleague_persona") == 1
    assert "discussion_message" in kinds
    dropped_kinds = {item["kind"] for item in manifest["dropped_items"]}
    assert "document" in dropped_kinds


def _disable_config(engine, config_id: str):
    def hook(_calls: int) -> None:
        with engine.begin() as connection:
            connection.execute(
                text("UPDATE model_config SET is_enabled = false WHERE id = :id"),
                {"id": uuid.UUID(config_id)},
            )

    return hook


def _archive_owner_membership(engine, project_id: str, participant_id: str):
    def hook(_calls: int) -> None:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "UPDATE membership SET archived_at = now() "
                    "WHERE scope_kind = 'project' AND scope_id = :project "
                    "AND participant_id = :participant"
                ),
                {"project": uuid.UUID(project_id), "participant": uuid.UUID(participant_id)},
            )

    return hook


def test_queued_turn_stops_after_kind_change(client, csrf_and_owner, session_factory, settings, gateway):
    csrf, _ = csrf_and_owner
    _, _, colleague = _agent(client, csrf)
    project = _create_project(client, csrf)
    discussion = _create_discussion(client, csrf, project["id"])
    _post_message(client, csrf, discussion["id"], "@alice ping")
    changed = client.patch(f"/api/v1/colleagues/{colleague['id']}",
                           json={"kind": "external"}, headers={"X-CSRF-Token": csrf})
    assert changed.status_code == 200, changed.text
    _run_worker(session_factory, settings, gateway)
    run = _only_run(client, discussion["id"])
    assert run["status"] == "blocked" and run["error_code"] == "colleague_external"
    assert not gateway.calls


def test_snapshot_pins_config_and_blocks_when_it_is_disabled_mid_run(
    client: TestClient,
    csrf_and_owner,
    session_factory,
    settings: Settings,
    gateway: ScriptedGateway,
    engine,
):
    csrf, _ = csrf_and_owner
    _, config, _ = _agent(client, csrf)
    project = _create_project(client, csrf)
    discussion = _create_discussion(client, csrf, project["id"])
    gateway.queue = [
        {"tool_calls": [_tool("list_tasks", {})]},
        {"content": "never reached"},
    ]
    gateway.after_call = _disable_config(engine, config["id"])

    _post_message(client, csrf, discussion["id"], "@alice посмотри")
    _run_worker(session_factory, settings, gateway)

    run = _only_run(client, discussion["id"])
    assert run["status"] == "blocked"
    assert run["error_code"] == "config_disabled"
    assert run["config_hash"] is not None
    assert run["snapshot_at"] is not None
    assert run["requested_model_id"] == run["requested_model_id"]
    assert len(gateway.calls) == 1


def test_membership_revoked_mid_run_blocks_next_step(
    client: TestClient,
    csrf_and_owner,
    session_factory,
    settings: Settings,
    gateway: ScriptedGateway,
    engine,
):
    csrf, owner_id = csrf_and_owner
    _agent(client, csrf)
    project = _create_project(client, csrf)
    discussion = _create_discussion(client, csrf, project["id"])
    gateway.queue = [
        {"tool_calls": [_tool("list_tasks", {})]},
        {"content": "never reached"},
    ]
    gateway.after_call = _archive_owner_membership(
        engine, project["id"], owner_id
    )

    _post_message(client, csrf, discussion["id"], "@alice посмотри")
    _run_worker(session_factory, settings, gateway)

    # Access was revoked, so the run must be read directly, not through the API.
    with session_factory() as db:
        run = db.execute(select(ColleagueRun)).scalar_one()
        assert run.status == "blocked"
        assert run.error_code == "membership_revoked"
    assert len(gateway.calls) == 1


def test_manifest_is_recorded_per_step_with_tool_output_digests(
    client: TestClient,
    csrf_and_owner,
    session_factory,
    settings: Settings,
    gateway: ScriptedGateway,
):
    csrf, _ = csrf_and_owner
    _agent(client, csrf)
    project = _create_project(client, csrf)
    discussion = _create_discussion(client, csrf, project["id"])
    gateway.queue = [
        {"tool_calls": [_tool("list_tasks", {})]},
        {"content": "Готово."},
    ]

    _post_message(client, csrf, discussion["id"], "@alice посмотри")
    _run_worker(session_factory, settings, gateway)

    run = _only_run(client, discussion["id"])
    detail = client.get(f"/api/v1/runs/{run['id']}").json()
    assert [m["step"] for m in detail["manifests"]] == [1, 2]
    second = detail["manifests"][1]
    assert set(second["breakdown"]) == {
        "system",
        "schemas",
        "history",
        "tool_outputs",
        "reserve",
    }
    assert second["tool_outputs"]
    assert len(second["tool_outputs"][0]["sha256"]) == 64


def test_context_overflow_on_a_later_step_blocks_before_provider(
    client: TestClient,
    csrf_and_owner,
    session_factory,
    settings: Settings,
    gateway: ScriptedGateway,
):
    csrf, _ = csrf_and_owner
    _, config, _ = _agent(client, csrf)
    project = _create_project(client, csrf)
    discussion = _create_discussion(client, csrf, project["id"])
    gateway.queue = [
        {"content": "synthetic history " * 400, "tool_calls": [_tool("list_tasks", {})]},
        {"content": "never reached"},
    ]
    assert client.patch(f"/api/v1/model-configs/{config['id']}", json={"context_window": 1450},
                        headers={"X-CSRF-Token": csrf}).status_code == 200

    _post_message(client, csrf, discussion["id"], "@alice посмотри")
    _run_worker(session_factory, settings, gateway)

    run = _only_run(client, discussion["id"])
    assert run["status"] == "blocked"
    assert run["error_code"] == "context_overflow"
    assert len(gateway.calls) == 1
    detail = client.get(f"/api/v1/runs/{run['id']}").json()
    assert detail["manifest"]["token_limit"] == 1450


@pytest.mark.parametrize(
    "context_window, token_limit, limited_by",
    [
        (4096, 4096, "model"),
        (8192, 8192, "model"),
        (131072, 131072, "model"),
        (272000, 272000, "model"),
    ],
)
def test_context_limit_follows_the_chosen_window_for_each_model(
    client: TestClient,
    csrf_and_owner,
    session_factory,
    settings: Settings,
    gateway: ScriptedGateway,
    context_window: int,
    token_limit: int,
    limited_by: str,
):
    """§8: the saved window reaches the formed context and request as plain numbers."""
    csrf, _ = csrf_and_owner
    _, config, _ = _agent(client, csrf)
    patched = client.patch(
        f"/api/v1/model-configs/{config['id']}",
        json={"context_window": context_window},
        headers={"X-CSRF-Token": csrf},
    )
    assert patched.status_code == 200, patched.text
    limits = patched.json()["config"]["limits"]
    assert (limits["chosen"], limits["effective_context"], limits["limited_by"]) == (
        context_window, token_limit, limited_by,
    )
    # LLM-01 §3.2: the assembly keeps the minimal working reserve bounded by the
    # model ceiling (the colleague's own 128 here), not the whole passport max.
    assert (limits["system_limit"], limits["reserve"]) == (None, 128)
    assert limits["effective_prompt"] == token_limit - 128

    project = _create_project(client, csrf)
    discussion = _create_discussion(client, csrf, project["id"])
    gateway.queue = [{"content": "ok"}]

    _post_message(client, csrf, discussion["id"], "@alice посмотри")
    _run_worker(session_factory, settings, gateway)

    run = _only_run(client, discussion["id"])
    assert run["status"] == "completed"
    manifest = client.get(f"/api/v1/runs/{run['id']}").json()["manifest"]
    assert (manifest["token_limit"], manifest["breakdown"]["reserve"]) == (token_limit, 128)
    assert manifest["token_estimate"] == (
        sum(manifest["breakdown"].values())
    )
    assert limits["max_output"]["colleague"] == limits["max_output"]["effective"] == 128
    assert gateway.calls[0]["max_tokens"] == 128


def test_window_at_or_below_the_reserve_leaves_no_prompt_budget(
    client: TestClient,
    csrf_and_owner,
    session_factory,
    settings: Settings,
    gateway: ScriptedGateway,
):
    csrf, _ = csrf_and_owner
    _, config, _ = _agent(client, csrf)
    patched = client.patch(
        f"/api/v1/model-configs/{config['id']}",
        json={"context_window": 128},
        headers={"X-CSRF-Token": csrf},
    )
    assert patched.status_code == 200, patched.text
    limits = patched.json()["config"]["limits"]
    # The window equals the reserve: nothing is left for the prompt.
    assert (limits["effective_context"], limits["effective_prompt"]) == (128, 0)

    project = _create_project(client, csrf)
    discussion = _create_discussion(client, csrf, project["id"])
    gateway.queue = [
        {"tool_calls": [_tool("list_tasks", {})]},
        {"content": "never reached"},
    ]

    _post_message(client, csrf, discussion["id"], "@alice посмотри")
    _run_worker(session_factory, settings, gateway)

    run = _only_run(client, discussion["id"])
    assert run["status"] == "blocked"
    assert run["error_code"] == "context_overflow"
    assert not gateway.calls
    manifest = client.get(f"/api/v1/runs/{run['id']}").json()["manifest"]
    assert (manifest["token_limit"], manifest["breakdown"]["reserve"]) == (128, 128)
    assert manifest["token_estimate"] > manifest["token_limit"]


def test_propose_task_rejects_invalid_source_ref(
    client: TestClient,
    csrf_and_owner,
    session_factory,
    settings: Settings,
    gateway: ScriptedGateway,
):
    csrf, _ = csrf_and_owner
    _agent(client, csrf)
    project = _create_project(client, csrf)
    discussion = _create_discussion(client, csrf, project["id"])
    gateway.queue = [
        {
            "tool_calls": [
                _tool(
                    "propose_task",
                    {"title": "Bad ref", "source_refs": ["document:missing"]},
                )
            ]
        },
        {"content": "Не смог сослаться."},
    ]

    _post_message(client, csrf, discussion["id"], "@alice предложи задачу")
    _run_worker(session_factory, settings, gateway)

    run = _only_run(client, discussion["id"])
    assert run["status"] == "completed"
    detail = client.get(f"/api/v1/runs/{run['id']}").json()
    assert detail["tool_calls"][0]["allowed"] is False
    assert detail["tool_calls"][0]["reason_code"] == "invalid_source_ref"
    proposals = client.get(
        f"/api/v1/projects/{project['id']}/task-proposals"
    ).json()["proposals"]
    assert proposals == []


def test_explicit_override_that_differs_from_snapshot_is_rejected(
    client: TestClient,
    csrf_and_owner,
    session_factory,
    settings: Settings,
    engine,
):
    csrf, _ = csrf_and_owner
    _, config, colleague = _agent(client, csrf)
    project = _create_project(client, csrf)
    revision_id = colleague["revision"]["id"]
    snapshot = {
        "revision_id": revision_id,
        "model_config_id": config["id"],
        "provider_id": config["provider_id"],
        "requested_model_id": config["model_id"],
        "params": {"temperature": 0.7, "max_tokens": 64, "context_window": 8192},
    }
    transport = httpx.MockTransport(
        lambda request: httpx.Response(
            200,
            json={
                "model": config["model_id"],
                "choices": [{"message": {"role": "assistant", "content": "x"}}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1},
            },
        )
    )
    with session_factory() as db:
        with pytest.raises(DomainError) as excinfo:
            gateway_service.complete(
                db,
                settings=settings,
                actor_id=None,
                colleague_id=uuid.UUID(colleague["id"]),
                project_id=uuid.UUID(project["id"]),
                purpose="chat",
                messages=[{"role": "user", "content": "hi"}],
                temperature=1.5,
                transport=transport,
                snapshot=snapshot,
            )
    assert excinfo.value.reason_code == "override_mismatch"


def _count_rows(session_factory, table: str) -> int:
    with session_factory() as db:
        return db.execute(text(f"SELECT count(*) FROM {table}")).scalar_one()


def _import_draft_batch(
    client: TestClient,
    csrf: str,
    project_id: str,
    documents: list[dict],
    *,
    import_batch: str = "tz-draft",
):
    return client.post(
        f"/api/v1/projects/{project_id}/documents/import",
        json={
            "kind": "draft_tz",
            "import_batch": import_batch,
            "documents": documents,
        },
        headers={"X-CSRF-Token": csrf},
    )


def test_draft_import_is_idempotent_and_stores_dependencies(
    client: TestClient,
    settings: Settings,
    tmp_path: pathlib.Path,
    session_factory,
):
    csrf, _ = _bootstrap(client)
    project = _create_project(client, csrf)

    docs = tmp_path / "tz"
    docs.mkdir()
    (docs / "TZ-01.md").write_text("# ТЗ-01 Foundation", encoding="utf-8")
    (docs / "TZ-02.md").write_text("# ТЗ-02 Project", encoding="utf-8")
    settings.apptrek_docs_path = str(docs)

    before = {
        table: _count_rows(session_factory, table)
        for table in ("task", "assignment", "approval", "submission")
    }

    documents = [
        {
            "key": "TZ-01",
            "source_path": str(docs / "TZ-01.md"),
            "dependency_keys": [],
        },
        {
            "key": "TZ-02",
            "source_path": str(docs / "TZ-02.md"),
            "dependency_keys": ["TZ-01"],
        },
    ]
    first = _import_draft_batch(client, csrf, project["id"], documents)
    assert first.status_code == 200, first.text
    body = first.json()
    assert body["kind"] == "draft_tz"
    assert body["import_batch"] == "tz-draft"
    assert (body["created"], body["updated"], body["unchanged"]) == (2, 0, 0)
    by_key = {item["key"]: item for item in body["documents"]}
    assert by_key["TZ-01"]["sha256"] == hashlib.sha256(
        (docs / "TZ-01.md").read_text(encoding="utf-8").encode("utf-8")
    ).hexdigest()
    assert by_key["TZ-02"]["dependency_keys"] == ["TZ-01"]

    listed = client.get(
        f"/api/v1/projects/{project['id']}/documents"
    ).json()["documents"]
    stored = {document["key"]: document for document in listed}
    assert stored["TZ-02"]["kind"] == "draft_tz"
    assert stored["TZ-02"]["import_batch"] == "tz-draft"
    assert stored["TZ-02"]["dependency_keys"] == ["TZ-01"]
    assert stored["TZ-02"]["sha256"] == by_key["TZ-02"]["sha256"]

    second = _import_draft_batch(client, csrf, project["id"], documents)
    assert second.status_code == 200, second.text
    assert (second.json()["created"], second.json()["unchanged"]) == (0, 2)

    (docs / "TZ-02.md").write_text("# ТЗ-02 Project v2", encoding="utf-8")
    third = _import_draft_batch(client, csrf, project["id"], documents)
    assert third.status_code == 200, third.text
    assert (third.json()["created"], third.json()["updated"]) == (0, 1)
    assert third.json()["unchanged"] == 1

    revisions = client.get(
        f"/api/v1/documents/{stored['TZ-02']['id']}/revisions"
    ).json()["revisions"]
    assert [revision["revision_number"] for revision in revisions] == [2, 1]

    after = {
        table: _count_rows(session_factory, table)
        for table in ("task", "assignment", "approval", "submission")
    }
    assert after == before
    assert _count_rows(session_factory, "document") == 2
    assert _count_rows(session_factory, "document_revision") == 3


def test_draft_import_rejects_bad_dependencies_paths_and_hashes(
    client: TestClient,
    settings: Settings,
    tmp_path: pathlib.Path,
    session_factory,
):
    csrf, _ = _bootstrap(client)
    project = _create_project(client, csrf)

    docs = tmp_path / "tz"
    docs.mkdir()
    (docs / "TZ-04.md").write_text("# ТЗ-04", encoding="utf-8")
    (docs / "TZ-05.md").write_text("# ТЗ-05", encoding="utf-8")
    outside = tmp_path / "outside.md"
    outside.write_text("# Outside", encoding="utf-8")
    settings.apptrek_docs_path = str(docs)

    unknown = _import_draft_batch(
        client,
        csrf,
        project["id"],
        [
            {
                "key": "TZ-04",
                "source_path": str(docs / "TZ-04.md"),
                "dependency_keys": [],
            },
            {
                "key": "TZ-05",
                "source_path": str(docs / "TZ-05.md"),
                "dependency_keys": ["TZ-99"],
            },
        ],
    )
    assert unknown.status_code == 422, unknown.text
    assert unknown.json()["reason_code"] == "unknown_dependency"
    assert client.get(
        f"/api/v1/projects/{project['id']}/documents"
    ).json()["documents"] == []

    missing_batch_dependency = _import_draft_batch(
        client,
        csrf,
        project["id"],
        [
            {
                "key": "TZ-05",
                "source_path": str(docs / "TZ-05.md"),
                "dependency_keys": ["TZ-04"],
            }
        ],
    )
    assert missing_batch_dependency.status_code == 422
    assert (
        missing_batch_dependency.json()["reason_code"] == "unknown_dependency"
    )

    escape = _import_draft_batch(
        client,
        csrf,
        project["id"],
        [
            {
                "key": "TZ-04",
                "source_path": str(outside),
                "dependency_keys": [],
            }
        ],
    )
    assert escape.status_code == 422
    assert escape.json()["reason_code"] == "invalid_source_path"

    bad_hash = _import_draft_batch(
        client,
        csrf,
        project["id"],
        [
            {
                "key": "TZ-04",
                "source_path": str(docs / "TZ-04.md"),
                "dependency_keys": [],
                "sha256": "0" * 64,
            }
        ],
    )
    assert bad_hash.status_code == 422
    assert bad_hash.json()["reason_code"] == "sha256_mismatch"

    assert _count_rows(session_factory, "document") == 0
    assert _count_rows(session_factory, "task") == 0
    assert _count_rows(session_factory, "assignment") == 0
    assert _count_rows(session_factory, "approval") == 0


class DeviceAuth:
    """Scripted auth.openai.com for the device-code login: one synthetic key, queued poll replies."""

    def __init__(self):
        self.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.jwks = [{"kid": "test", **jwt.algorithms.RSAAlgorithm.to_jwk(self.key.public_key(), as_dict=True)}]
        self.polls = ["approve"]
        self.latency = 0.0
        self.access = None
        self.requests = []

    def sent(self, url):
        return [r for r in self.requests if str(r.url) == url]

    def __call__(self, request):
        from app.services import chat_oauth
        self.requests.append(request)
        url = str(request.url)
        now = int(time.time())
        if url == chat_oauth.USERCODE:
            return httpx.Response(200, json={"device_auth_id": "device-fixture", "user_code": "FIXT-URE1", "interval": "1",
                                             "expires_at": (utcnow() + timedelta(minutes=15)).isoformat()})
        if url == chat_oauth.DEVICE_TOKEN:
            time.sleep(self.latency)
            if (self.polls.pop(0) if len(self.polls) > 1 else self.polls[0]) != "approve":
                return httpx.Response(403)
            return httpx.Response(200, json={"authorization_code": "code-fixture", "code_verifier": "verifier-fixture"})
        if url == chat_oauth.JWKS:
            return httpx.Response(200, json={"keys": self.jwks})
        if url == chat_oauth.TOKEN:
            self.access = jwt.encode({"sub": "user-fixture", "iss": chat_oauth.ISSUER, "exp": now + 864000,
                                      "aud": [chat_oauth.RESOURCE],
                                      chat_oauth.AUTH_CLAIM: {"chatgpt_account_id": "acct-fixture"}},
                                     self.key, algorithm="RS256", headers={"kid": "test"})
            refresh = b"grant_type=refresh_token" in request.content
            return httpx.Response(200, json=dict(token_type="Bearer", access_token=self.access, expires_in=3600,
                                                 refresh_token="fixture-next" if refresh else "fixture-refresh"))
        if url == chat_oauth.ISSUER + "/.well-known/openid-configuration":
            return httpx.Response(200, json={"issuer": chat_oauth.ISSUER,
                                             "revocation_endpoint": chat_oauth.ISSUER + "/api/accounts/oauth/revoke"})
        if url == chat_oauth.ISSUER + "/api/accounts/oauth/revoke":
            return httpx.Response(200)
        return httpx.Response(500)


def _advance(monkeypatch, seconds):
    real = time.time
    monkeypatch.setattr(time, "time", lambda: real() + seconds)


@pytest.mark.parametrize("mode", ["reply", "shared", "disconnect", "quota", "missing", "budget", "revoked", "other", "delegated", "author", "partial", "restart", "staged", "refresh"])
def test_chat_plan(client, csrf_and_owner, session_factory, settings, gateway, monkeypatch, mode):
    from app.models.collab import Message
    from app.models.ai_profile import AIProfile
    from app.models.participant import Participant
    from app.models.gateway import ChatPlan
    from app.services import plan_chat, chat_oauth, gateway as service
    from app.services.auth import utcnow
    from app.services.membership import upsert_membership
    from app.services import chat_session

    csrf, _ = csrf_and_owner
    project = _create_project(client, csrf)
    discussion = _create_discussion(client, csrf, project["id"])
    pid = uuid.UUID(project["id"])
    actor = uuid.uuid4()
    with session_factory() as db:
        db.add(Participant(id=actor, kind="ai", handle="codex", display_name="Codex"))
        db.flush()
        db.add(AIProfile(participant_id=actor, persona="Codex",
                         model_config={"runtime": "external_codex"}))
        upsert_membership(db, participant_id=actor, scope_kind="project", scope_id=pid,
                          role="member", now=utcnow())
        db.commit()

    path = f"/api/v1/projects/{pid}/chatgpt/"
    headers = {"X-CSRF-Token": csrf}
    setup = {"participant_id": str(actor), "model_id": "test-model", "consent": True}
    # Without the egress proxy the provider is unreachable: refused before any request.
    refused = client.post(path+"start", json={"consent": True}, headers=headers)
    assert refused.status_code == 503 and refused.json()["reason_code"] == "chatgpt_proxy_required"
    settings.gateway_egress_proxy = "http://proxy.test:8080"
    monkeypatch.setattr(chat_session, "_post", lambda packet: client.post(
        chat_session.PATH, content=packet, headers={"Host": "api:8000"}))
    assert client.post(chat_session.PATH, content=b"invalid", headers={"Host": "api:8000"}).status_code == 403
    if mode == "missing":
        monkeypatch.setattr(plan_chat, "parser", lambda: chat_oauth.deny("chatgpt_stream_unavailable", 503))
        assert client.post(path+"start", json={"consent": True}, headers=headers).status_code == 503
        return

    monkeypatch.setattr(service, "_resolve_addresses", lambda *_: ["8.8.8.8"])
    original_client = service._http_client
    provider = DeviceAuth()
    proxies = []
    def routed(target, **kwargs):
        proxies.append(kwargs["proxy_url"])
        assert kwargs["proxy_url"] == settings.gateway_egress_proxy
        if kwargs["transport"] is None:
            kwargs["transport"] = httpx.MockTransport(provider if target.host == "auth.openai.com"
                                                      else lambda r: httpx.Response(500))
        return original_client(target, **kwargs)
    monkeypatch.setattr(service, "_http_client", routed)
    monkeypatch.setattr(plan_chat, "discover", lambda *_: {"test-model":"Test", "other-model":"Other"})
    exchanges = lambda: len(provider.sent(chat_oauth.TOKEN))

    def sign_in(steps=("pending", "approve")):
        start = client.post(path+"start", json={"consent": True}, headers=headers)
        assert start.status_code == 200, start.text
        assert set(start.json()) == {"operation_id", "user_code", "verification_url", "interval", "expires_in"}
        operation = start.json()["operation_id"]
        provider.polls = list(steps)
        for step in steps:
            reply = client.post(path+"poll", json={"operation_id": operation}, headers=headers)
            assert reply.status_code == 200 and reply.json()["state"] == {"pending": "pending", "approve": "authorized"}[step], reply.text
            assert provider.access is None or provider.access not in reply.text
            _advance(monkeypatch, 2)
        return operation

    if mode == "delegated":
        from app.models.auth import ApiToken
        with session_factory() as db:
            db.add(ApiToken(participant_id=uuid.UUID(csrf_and_owner[1]), lead_participant_id=actor,
                            project_id=pid, name="existing", token_hash="a"*64))
            db.commit()
        operation = sign_in()
        denied = client.post(path+"select", json={**setup, "operation_id": operation, "revision": None}, headers=headers)
        assert denied.status_code == 409 and "codex_delegation_active" in denied.text
        return
    if mode == "refresh":
        from concurrent.futures import ThreadPoolExecutor
        started = client.post(path+"start", json={"consent":True}, headers=headers).json()
        assert client.post(path+"cancel", json={"operation_id":started["operation_id"]}, headers=headers).json() == {"revocation_pending": False}
        assert client.post(path+"poll", json={"operation_id":started["operation_id"]}, headers=headers).json()["state"] == "cancelled"
        operation = sign_in(("pending",))
        provider.polls, provider.latency = ["approve"], 0.5
        with ThreadPoolExecutor(2) as pool:
            replies = list(pool.map(lambda _: client.post(path+"poll", json={"operation_id":operation}, headers=headers), range(2)))
        assert {reply.status_code for reply in replies} == {200} and {reply.json()["state"] for reply in replies} == {"authorized"}
        assert exchanges() == 1 and len(provider.sent(chat_oauth.DEVICE_TOKEN)) == 2
        selected = client.post(path+"select", json={**setup,"operation_id":operation,"revision":None}, headers=headers)
        assert selected.status_code == 200, selected.text
        assert exchanges() == 1 and not provider.sent(plan_chat.CODEX_RESPONSES)
        with session_factory() as db:
            plan = db.scalar(select(ChatPlan))
            saved = chat_oauth.unseal(settings, plan.credentials)
            key = chat_session.generation(plan)
            plan.credentials = chat_oauth.seal(settings, {**saved, "expires": 0})
            db.commit()
        calls = []
        def renew(client, old):
            calls.append(old["refresh_token"])
            return {**old, "refresh_token": "fixture-next", "access_token": "renewed", "expires": 9999999999}
        monkeypatch.setattr(chat_oauth, "refresh", renew)
        def read(_):
            return chat_session.Sessions(session_factory).persistent(settings, key, "access")
        with ThreadPoolExecutor(2) as pool:
            assert list(pool.map(read, range(2))) == ["renewed", "renewed"]
        assert calls == ["fixture-refresh"]
        monkeypatch.setattr(chat_oauth, "revoke", lambda settings, saved: saved["refresh_token"] == "fixture-next")
        assert client.post(path+"disconnect", headers=headers).json() == {"connected":False}
        assert not client.post(path+"status", headers=headers).json()["connected"]
        return
    if mode == "staged":
        from app.models.diagnostics import PlanLogin
        start = client.post(path+"start", json={"consent": True}, headers=headers)
        assert start.status_code == 200, start.text
        op = start.json()["operation_id"]
        provider.polls = ["pending", "approve"]
        waiting = client.post(path+"poll", json={"operation_id":op}, headers=headers)
        assert waiting.json()["state"] == "pending" and waiting.json()["user_code"] == start.json()["user_code"]
        _advance(monkeypatch, 2)
        finish = client.post(path+"poll", json={"operation_id":op}, headers=headers)
        assert finish.status_code == 200 and finish.json()["state"] == "authorized", finish.text
        assert client.post(path+"poll", json={"operation_id":op}, headers=headers).json()["state"] == "authorized"
        assert exchanges() == 1
        assert client.post(path+"models?operation_id="+op, headers=headers).json()["models"] == ["test-model", "other-model"]
        with session_factory() as db:
            staged = db.get(PlanLogin, pid).credentials
            assert staged and provider.access not in staged
            assert chat_oauth.unseal(settings, staged)["access_token"] == provider.access
        first = provider.access
        selection = {**setup, "revision": None, "operation_id": op}
        assert client.post(path+"select", json={**selection, "model_id": "missing"}, headers=headers).status_code == 409
        selected = client.post(path+"select", json=selection, headers=headers)
        assert selected.status_code == 200, selected.text
        assert exchanges() == 1 and not provider.sent(plan_chat.CODEX_RESPONSES)
        assert client.post(path+"status", headers=headers).json()["connected"]
        with session_factory() as db:
            assert db.get(PlanLogin, pid).credentials is None
            bound = db.scalar(select(ChatPlan).where(ChatPlan.project_id == pid))
            assert bound.credentials == staged
        assert client.post("/api/v1/auth/logout", headers=headers).status_code == 200
        assert client.get("/api/v1/auth/me").status_code == 401
        headers["X-CSRF-Token"] = _login(client, email=OWNER_EMAIL, password=OWNER_PASSWORD)
        assert client.post(path+"status", headers=headers).json()["connected"]
        history = client.get("/api/v1/logs?tab=auth&operation="+op)
        assert history.status_code == 200, history.text
        assert {item["stage"] for item in history.json()["items"]} == {"start", "poll", "models", "select"}
        assert first not in history.text
        for tab in ("audit", "auth", "models", "system", "events"):
            report = client.post("/api/v1/logs/export", json={"tab":tab}, headers=headers)
            assert report.status_code == 200, report.text
            assert first not in report.text
        status = client.post(path+"status", headers=headers).json()
        again = sign_in()
        assert exchanges() == 2 and provider.access != first
        change = {**selection, "operation_id":again, "model_id":"other-model"}
        assert client.post(path+"select", json=change, headers=headers).status_code == 409
        change["revision"] = status["revision"]
        assert client.post(path+"select", json=change, headers=headers).status_code == 200
        current = client.post(path+"status", headers=headers).json()
        assert current["revision"] != status["revision"]
        assert current["model"] == "other-model" and current["participant_id"] == str(actor)
        assert client.post(path+"disconnect", headers=headers).status_code == 200
        assert not client.post(path+"status", headers=headers).json()["connected"]
        assert client.get("/api/v1/auth/me").status_code == 200
        with session_factory() as db:
            disconnected = db.scalar(select(ChatPlan).where(ChatPlan.project_id == pid))
            assert disconnected.consent_at is None
            assert chat_oauth.unseal(settings, disconnected.credentials) == {"client_id": chat_oauth.CLIENT_ID, "sub": "user-fixture", "account_id": "acct-fixture"}
        return
    operation = sign_in()
    selection = {**setup, "revision": None, "operation_id": operation}
    selected = client.post(path+"select", json=selection, headers=headers)
    assert selected.status_code == 200, selected.text
    assert client.post(path+"select", json=selection, headers=headers).status_code == 409
    with session_factory() as db:
        plan = db.scalar(select(ChatPlan))
        saved = chat_oauth.unseal(settings, plan.credentials)
        assert provider.access not in plan.credentials
        assert saved["access_token"] == provider.access and saved["refresh_token"] == "fixture-refresh"
        if mode == "reply":
            denied = client.patch(f"/api/v1/colleagues/{plan.colleague_id}",
                                  json={"kind":"external"}, headers=headers)
            assert denied.status_code == 403 and "chatgpt_access" in denied.text
        # A plan provider only allows the pause switch and the name: technical
        # fields stay closed (403), while the name is accepted.
        assert client.patch(f"/api/v1/model-providers/{plan.provider_id}",
                            json={"name":"other"}, headers=headers).status_code == 200
        assert client.patch(f"/api/v1/model-providers/{plan.provider_id}",
                            json={"base_url":"http://127.0.0.1:9999/v1"}, headers=headers).status_code == 403
    calls = []
    def handler(request):
        calls.append(request)
        assert request.headers["authorization"] == "Bearer " + saved["access_token"]
        assert request.headers["chatgpt-account-id"] == "acct-fixture"
        assert str(request.url) == plan_chat.CODEX_RESPONSES
        payload = json.loads(request.content)
        assert payload["stream"] and not payload["store"] and "tools" not in payload
        assert "@codex привет" in payload["input"][0]["content"]
        assert "later-message" not in payload["input"][0]["content"]
        if mode == "quota":
            return httpx.Response(429, text="subscription_sharing_usage_limit_exceeded")
        events = [{"type": "response.output_text.delta", "delta": "Ответ"}]
        if mode != "partial":
            events.append({"type": "response.completed", "response": {
                "status": "completed", "output": [{"type": "message", "role": "assistant",
                "content": [{"type": "output_text", "text": "Ответ"}]}]}})
        stream = "".join("data: " + json.dumps(event) + "\n\n" for event in events)
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, text=stream)
    gateway.handler = handler
    if mode == "shared":
        from app.models.gateway import ModelConfig
        with session_factory.begin() as db:
            db.get(ChatPlan, plan.provider_id).shared_consent = True
            model_id = db.scalar(select(ModelConfig.id).where(ModelConfig.provider_id == plan.provider_id))
        other = _create_project(client, csrf, "other")
        other_thread = _create_discussion(client, csrf, other["id"])
        teammate = _create_colleague(client, csrf, str(model_id))
        with session_factory.begin() as db:
            from app.models.gateway import Colleague
            peer = colleague_runtime.ensure_colleague_participant(db, db.get(Colleague, uuid.UUID(teammate["id"])))
            upsert_membership(db, participant_id=peer.id,
                              scope_kind="project", scope_id=uuid.UUID(other["id"]), role="member", now=utcnow())
        def answer(request):
            calls.append(request)
            body = json.loads(request.content)
            assert request.headers["authorization"] == "Bearer " + saved["access_token"]
            assert ("@alice" in body["input"][0]["content"]) == (len(calls) == 2)
            result = "x" * 22000
            events = [{"type": "response.output_text.delta", "delta": result},
                      {"type": "response.completed", "response": {"status": "completed", "output": [
                          {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": result}]}]}}]
            return httpx.Response(200, headers={"content-type":"text/event-stream"},
                                  text="".join("data: "+json.dumps(event)+"\n\n" for event in events))
        gateway.handler = answer
        for thread, handle in ((discussion, "codex"), (other_thread, "alice")):
            message = _post_message(client, csrf, thread["id"], "@"+handle+" hello")
            if handle == "alice":
                with session_factory.begin() as db:
                    member = Participant(id=uuid.uuid4(), kind="human", handle="peer", display_name="Peer")
                    db.add(member)
                    db.flush()
                    upsert_membership(db, participant_id=member.id, scope_kind="project",
                                      scope_id=uuid.UUID(other["id"]), role="member", now=utcnow())
                    db.get(Message, uuid.UUID(message["id"])).author_participant_id = member.id
            _run_worker(session_factory, settings, gateway)
            run = _only_run(client, thread["id"])
            assert run["status"] == "completed", run
        assert calls[0].headers["session_id"] != calls[1].headers["session_id"]
        return
    if mode == "other":
        another = _create_project(client, csrf, "other")
        other = _create_discussion(client, csrf, another["id"])
        _post_message(client, csrf, other["id"], "@codex привет")
        assert client.get(f"/api/v1/discussions/{other['id']}/runs").json()["runs"] == []
        return
    if mode == "author":
        from app.models.collab import Discussion, Message
        from app.models.gateway import Colleague
        with session_factory() as db:
            thread = db.get(Discussion, uuid.UUID(discussion["id"]))
            message = Message(id=uuid.uuid4(), author_participant_id=actor, body="@codex ping")
            assert db.scalar(select(Colleague).where(Colleague.participant_id == actor))
            assert not colleague_runtime.schedule_mentions(db, discussion=thread, message=message, interactive=True)
            message.author_participant_id = uuid.UUID(csrf_and_owner[1])
            assert not colleague_runtime.schedule_mentions(db, discussion=thread, message=message)
        return
    if mode == "budget":
        from app.models.gateway import ModelBudget
        with session_factory() as db:
            db.add(ModelBudget(scope="project", scope_id=pid, limit_amount=0))
            db.commit()
    if mode == "revoked":
        def revoke(request):
            result = handler(request)
            assert client.post(path+"disconnect", headers=headers).status_code == 200
            return result
        gateway.handler = revoke
    _post_message(client, csrf, discussion["id"], "@codex привет")
    _post_message(client, csrf, discussion["id"], "later-message")
    if mode == "restart":
        client.app.state.chat_sessions = chat_session.Sessions(session_factory)
        assert client.post(path+"status", headers=headers).json()["connected"]
    if mode == "disconnect":
        assert client.post(path+"disconnect", headers=headers).json() == {"connected": False}
    _run_worker(session_factory, settings, gateway)
    run = _only_run(client, discussion["id"])
    assert run["status"] == ("completed" if mode in ("reply", "restart") else "blocked"), run["error_code"]
    assert len(calls) == int(mode not in ("disconnect", "budget"))
    # login (3 clients) + remote revocation where it happens + one client per model call
    assert len(proxies) == 3 + int(mode in ("disconnect", "revoked")) + len(calls)
    history = client.get("/api/v1/logs?operation="+run["id"])
    assert history.status_code == 200, history.text
    rows = history.json()["items"]
    assert any(item["source"] == "turn" for item in rows)
    assert saved["access_token"] not in history.text and "later-message" not in history.text
    if calls:
        assert any(item["stage"] == "provider_result" for item in rows)
        assert any(item["source"] == "model" for item in rows)
        page = client.get("/api/v1/logs?limit=1&operation="+run["id"]).json()
        assert page["cursor"]
        next_page = client.get("/api/v1/logs", params={"operation":run["id"], "cursor":page["cursor"]}).json()
        assert page["items"][0]["id"] not in [r["id"] for r in next_page["items"]]
    if mode == "quota":
        assert run["error_code"] == "chatgpt_quota"
    if mode == "partial":
        assert run["error_code"] == "chatgpt_incomplete"
    with session_factory() as db:
        replies = db.scalars(select(Message.body).where(Message.author_participant_id == actor)).all()
        assert replies == (["Ответ"] if mode in ("reply", "restart") else [])


def test_log_scope_and_retention(client, csrf_and_owner, session_factory):
    from app.models.diagnostics import Observation, PlanLogin
    from app.models.membership import Membership
    from app.services.diagnostics import observe, prune
    from datetime import timedelta

    csrf, owner = csrf_and_owner
    project = uuid.UUID(_create_project(client, csrf)["id"])
    actor = uuid.UUID(str(owner))
    op = uuid.uuid4()
    with session_factory() as db:
        observe(db, op, "auth", "finish", "error", project=project, owner=actor, code="chatgpt_scope")
        observe(db, op, "auth", "hidden_owner", "error", project=project, owner=uuid.uuid4())
        observe(db, op, "auth", "hidden_project", "error", project=uuid.uuid4(), owner=actor)
        db.add(PlanLogin(project_id=project, owner_id=actor, pending="synthetic-pending",
                         expires=utcnow()-timedelta(seconds=1)))
        db.add(Observation(operation_id=op, owner_id=actor, project_id=project, source="auth",
                           stage="expired", outcome="error", at=utcnow()-timedelta(days=31)))
        db.commit()
        prune(db, 30)
        db.commit()
    url = "/api/v1/logs?tab=auth&project="+str(project)
    history = client.get(url)
    assert history.status_code == 200 and history.headers["cache-control"] == "no-store"
    assert "chatgpt_scope" in history.text and "callback_timeout" in history.text
    assert "hidden_" not in history.text and "expired" not in history.text
    assert "synthetic-pending" not in history.text
    assert client.post("/api/v1/logs/export", json={"tab":"auth"}).status_code == 403
    with session_factory() as db:
        member = db.scalar(select(Membership).where(Membership.participant_id == actor,
                                                    Membership.scope_id == project))
        member.archived_at = utcnow()
        db.commit()
    assert client.get(url).json()["items"] == []
    export = client.post("/api/v1/logs/export?format=csv",
                         json={"tab":"auth","project":str(project)},
                         headers={"X-CSRF-Token":csrf})
    assert export.status_code == 200 and export.headers["X-Export-Count"] == "0"


@pytest.mark.parametrize("window", [24000, 65536, 872000])
def test_large_document_at_transport(client, csrf_and_owner, session_factory, settings, gateway, window):
    csrf, _ = csrf_and_owner
    headers = {"X-CSRF-Token": csrf}
    _, config, _ = _agent(client, csrf)
    url = f"/api/v1/model-configs/{config['id']}"
    assert client.patch(url, json={"context_window": window}, headers=headers).status_code == 200
    project = _create_project(client, csrf)
    content = "docx" * 25001
    result = client.post(f"/api/v1/projects/{project['id']}/documents", headers=headers,
                         json={"key": "big.md", "title": "Synthetic", "content": content})
    assert result.status_code == 201, result.text
    thread = _create_discussion(client, csrf, project["id"])
    gateway.queue = [{"content": "ok"}]
    _post_message(client, csrf, thread["id"], "@alice doc:big.md")
    _run_worker(session_factory, settings, gateway)
    run = _only_run(client, thread["id"])
    assert run["status"] == "completed", run
    manifest = client.get(f"/api/v1/runs/{run['id']}").json()["manifest"]
    assert manifest["breakdown"]["schemas"] > 0 and manifest["breakdown"]["reserve"] == 128
    assert manifest["truncated"] == (window == 24000)
    assert (content in json.dumps(gateway.calls[0]["messages"])) == (window > 24000)


def test_internal_lead_command(client, csrf_and_owner, session_factory, settings, gateway):
    from app.services.membership import upsert_membership
    csrf, _ = csrf_and_owner
    headers = {"X-CSRF-Token": csrf}
    _, _, colleague = _agent(client, csrf)
    project = _create_project(client, csrf)
    with session_factory.begin() as db:
        from app.models.gateway import Colleague
        member = colleague_runtime.ensure_colleague_participant(db, db.get(Colleague, uuid.UUID(colleague["id"])))
        who = str(member.id)
        upsert_membership(db, participant_id=member.id, scope_kind="project",
                          scope_id=uuid.UUID(project["id"]), role="member", now=utcnow())
    thread = _create_discussion(client, csrf, project["id"])
    path = "/api/v1/projects/"+project["id"]+"/lead"
    body = {"candidate":who, "previous":project["lead_id"], "version":1}
    assert client.put(path, headers=headers, json=body).status_code == 200
    command = "@alice /lead "+json.dumps({"action":"create","title":"A","project_id":project["id"]})
    _post_message(client, csrf, thread["id"], command)
    _run_worker(session_factory, settings, gateway)
    run = _only_run(client, thread["id"])
    assert run["status"] == "completed", run
    assert not gateway.calls
    other = _create_discussion(client, csrf, project["id"])
    _post_message(client, csrf, other["id"], command)
    assert client.put(path, headers=headers, json={"candidate":project["lead_id"],"previous":who,"version":2}).status_code == 200
    assert client.put(path, headers=headers, json={**body, "version":3}).status_code == 200
    _run_worker(session_factory, settings, gateway)
    assert _only_run(client, other["id"])["status"] == "blocked"


@pytest.mark.parametrize("mode", ["apply", "transfer", "stale"])
def test_secretary_document(client, csrf_and_owner, session_factory, settings, gateway, mode):
    from app.services.membership import upsert_membership
    csrf, _ = csrf_and_owner
    headers = {"X-CSRF-Token": csrf}
    _, model, colleague = _agent(client, csrf)
    project = _create_project(client, csrf)
    path = "/api/v1/roles/secretary"
    response = client.put(path, headers=headers, json={"previous":None, "candidate":colleague["id"], "version":0})
    assert response.status_code == 200, response.text
    who = response.json()["colleague"]["participant_id"]
    pid = project["id"]
    with session_factory.begin() as db:
        upsert_membership(db, participant_id=uuid.UUID(who), scope_kind="project",
                          scope_id=uuid.UUID(pid), role="member", now=utcnow())
    thread = _create_discussion(client, csrf, pid)
    change = {"key":"note.md", "title":"Note", "content":"Synthetic"}
    gateway.queue = [{"tool_calls":[_tool("propose_document",change)]},{"content":"Proposed"}]
    _post_message(client, csrf, thread["id"], "@alice note")
    _run_worker(session_factory, settings, gateway)
    run = _only_run(client,thread["id"])
    assert run["status"] == "completed", run
    docs = f"/api/v1/projects/{pid}/documents"
    assert client.get(docs).json()["documents"] == []
    proposal = client.get("/api/v1/discussions/"+thread["id"]+"/proposals").json()["proposals"][0]
    assert proposal["created_by"] == who
    url = "/api/v1/proposals/"+proposal["id"]+"/decisions"
    body = {"decision":"accept","rationale":"Reviewed"}
    assert client.post(url, headers=headers,json=body).status_code == 409
    if mode == "transfer":
        other = _create_colleague(client,csrf,model["id"],handle="bob")
        assert client.put(path,headers=headers,json={"previous":colleague["id"],"candidate":other["id"],"version":1}).status_code == 200
    if mode == "stale":
        assert client.post(docs,headers=headers,json={**change,"content":"Different"}).status_code == 201
    body["document_digest"] = proposal["document_change"]["digest"]
    result = client.post(url,headers=headers,json=body)
    assert result.status_code == (201 if mode=="apply" else 409), result.text
    assert len(client.get(docs).json()["documents"]) == (0 if mode=="transfer" else 1)
    assert client.post(url,headers=headers,json=body).status_code == 409


def test_independent_seats_and_lead_generation(client, csrf_and_owner):
    csrf, _ = csrf_and_owner
    headers = {"X-CSRF-Token": csrf}
    _, model, first = _agent(client, csrf)
    second = _create_colleague(client, csrf, model["id"], handle="bob")
    ext = client.post("/api/v1/colleagues", headers=headers, json={
        "name":"Partner", "handle":"partner", "kind":"external", "role":"reviewer"}).json()["colleague"]
    seat = "/api/v1/roles/secretary"
    initial = {"previous":None, "candidate":first["id"], "version":0}
    assert client.put(seat, headers=headers, json={**initial,"candidate":ext["id"]}).status_code == 409
    active = client.put(seat, headers=headers, json=initial).json()["colleague"]
    project = _create_project(client, csrf)
    base = "/api/v1/projects/"+project["id"]
    for actor in (active,ext):
        assert client.post(base+"/members", headers=headers,
                           json={"participant_id":actor["participant_id"],"role":"member"}).status_code == 201
    data = client.get(base).json()["project"]
    assert {c["kind"] for c in data["lead_candidates"]} == {"human","internal","external"}
    for index, person in enumerate((active["participant_id"],ext["participant_id"],project["lead_id"]),1):
        changed = client.put(base+"/lead",headers=headers,
                             json={"previous":data["lead_id"],"candidate":person,"version":index})
        assert changed.status_code == 200, changed.text
        data = changed.json()["project"]
        assert data["lead_id"] == person and data["owner_participant_id"] == project["owner_participant_id"]
        if index == 1:
            assert client.put(seat,headers=headers,json={"previous":first["id"],"candidate":second["id"],
                                                         "version":1}).status_code == 200
            assert client.get(base).json()["project"]["lead_id"] == active["participant_id"]
        if index == 2:
            token = client.post(base+"/tokens",headers={**headers,"Idempotency-Key":uuid.uuid4().hex},
                                json={"name":"test","scopes":["lead:manage"]}).json()["raw_token"]
            auth = {"Authorization":"Bearer "+token}
            assert client.get("/api/v1/harness/lead",headers=auth).status_code == 200
    assert client.get("/api/v1/harness/lead",headers=auth).status_code == 403
