"""Integration tests for the Model Gateway (ТЗ-03 stage 1).

Covers provider/key handling, egress validation, connection testing, run
journaling for success/timeout/error, budget reservation and rejection,
append-only colleague revisions, admin-only mutation and project isolation of
the run journal. Requires a real PostgreSQL (``APPTREK_IT=1``); the provider is
a local ``httpx.MockTransport`` so no network is used.
"""

import json
import pathlib
from decimal import Decimal

import httpx
import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text
from sqlalchemy.exc import DBAPIError

from app.config import Settings
from app.main import create_app

BACKEND_DIR = pathlib.Path(__file__).resolve().parents[1]

pytestmark = pytest.mark.integration

OWNER_EMAIL = "owner@example.com"
OWNER_PASSWORD = "correct horse battery staple"
OWNER_HANDLE = "owner"
OTHER_EMAIL = "other@example.com"
OTHER_PASSWORD = "another long password"
OTHER_HANDLE = "other"

FAKE_BASE_URL = "http://127.0.0.1:9999/v1"
MODEL = "qwen4-35b-a3b"


class FakeOpenAI:
    """Deterministic stand-in for an OpenAI-compatible chat endpoint."""

    def __init__(self) -> None:
        self.calls: list[dict] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        payload = json.loads(request.content)
        self.calls.append(payload)
        model = payload.get("model")
        if model == "slow":
            raise httpx.ReadTimeout("slow provider", request=request)
        if model == "broken":
            return httpx.Response(500, json={"error": {"message": "boom"}})
        return httpx.Response(
            200,
            json={
                "model": MODEL,
                "choices": [
                    {"message": {"role": "assistant", "content": "hello!"}}
                ],
                "usage": {"prompt_tokens": 11, "completion_tokens": 5},
            },
        )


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
                    "model_budget, model_run, colleague_revision, "
                    "colleague, model_config, model_provider, audit_event, "
                    "login_attempt, login_challenge, totp_backup_code, "
                    "api_token, session, invitation, membership, "
                    "human_account, ai_profile, participant, project "
                    "RESTART IDENTITY CASCADE"
                )
            )
    finally:
        engine.dispose()
    yield


@pytest.fixture
def fake() -> FakeOpenAI:
    return FakeOpenAI()


@pytest.fixture
def settings(postgres_url: str) -> Settings:
    return Settings(
        database_url=postgres_url,
        app_secret_key="unit-test-secret-key-for-gateway",
        session_cookie_secure=False,
        trust_forwarded_for=True,
        argon2_time_cost=2,
        argon2_memory_cost=16384,
        argon2_parallelism=2,
        gateway_egress_allowlist="127.0.0.1:9999",
    )


@pytest.fixture
def app(settings: Settings, fake: FakeOpenAI):
    application = create_app(settings)
    application.state.gateway_transport = httpx.MockTransport(fake.handler)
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


def _create_provider(
    client: TestClient,
    csrf: str,
    *,
    base_url: str = FAKE_BASE_URL,
    api_key: str | None = None,
    name: str = "Local",
) -> dict:
    response = client.post(
        "/api/v1/model-providers",
        json={
            "name": name,
            "base_url": base_url,
            "api_key": api_key,
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["provider"]


def _create_config(
    client: TestClient,
    csrf: str,
    provider_id: str,
    *,
    model_id: str = MODEL,
    cost_input: float = 0.0,
    cost_output: float = 0.0,
) -> dict:
    response = client.post(
        "/api/v1/model-configs",
        json={
            "provider_id": provider_id,
            "model_id": model_id,
            "display_name": model_id,
            "cost_input_per_1k": cost_input,
            "cost_output_per_1k": cost_output,
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["config"]


def _create_colleague(
    client: TestClient,
    csrf: str,
    model_config_id: str,
    *,
    handle: str = "alice",
) -> dict:
    response = client.post(
        "/api/v1/colleagues",
        json={
            "name": "Alice",
            "handle": handle,
            "role": "developer",
            "persona_text": "You are Alice.",
            "model_config_id": model_config_id,
            "max_tokens": 64,
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["colleague"]


def _complete(
    client: TestClient,
    csrf: str,
    colleague_id: str,
    *,
    project_id: str | None = None,
):
    return client.post(
        f"/api/v1/colleagues/{colleague_id}/complete",
        json={
            "purpose": "chat",
            "messages": [{"role": "user", "content": "hi"}],
            "project_id": project_id,
        },
        headers={"X-CSRF-Token": csrf},
    )


def test_provider_key_is_masked_and_never_returned(client: TestClient):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf, api_key="super-secret-key-abcd")

    assert provider["has_api_key"] is True
    assert provider["masked_api_key"] == "***abcd"
    assert "super-secret-key-abcd" not in json.dumps(provider)

    listed = client.get("/api/v1/model-providers").json()["providers"]
    assert listed[0]["masked_api_key"] == "***abcd"
    assert "super-secret-key-abcd" not in json.dumps(listed)


@pytest.mark.parametrize(
    "base_url",
    ["http://evil.example.com/v1", "file:///etc/passwd", "ftp://127.0.0.1/v1"],
)
def test_egress_rejects_unlisted_schemes_and_hosts(client: TestClient, base_url: str):
    csrf, _ = _bootstrap(client)
    response = client.post(
        "/api/v1/model-providers",
        json={"name": "Bad", "base_url": base_url},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 422, response.text
    assert response.json()["reason_code"] == "invalid_base_url"


def test_connection_test_does_not_write_a_run(client: TestClient, fake: FakeOpenAI):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    _create_config(client, csrf, provider["id"])

    response = client.post(
        f"/api/v1/model-providers/{provider['id']}/test",
        json={},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["ok"] is True
    assert body["error_code"] is None
    assert body["latency_ms"] >= 0
    assert fake.calls[0]["max_tokens"] == 1

    runs = client.get("/api/v1/model-runs").json()
    assert runs["total"] == 0


def test_complete_success_records_actual_model_and_usage(
    client: TestClient, fake: FakeOpenAI
):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])
    colleague = _create_colleague(client, csrf, config["id"])

    response = _complete(client, csrf, colleague["id"])
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["content"] == "hello!"
    run = body["run"]
    assert run["status"] == "ok"
    assert run["actual_model_id"] == MODEL
    assert run["requested_model_id"] == MODEL
    assert run["prompt_tokens"] == 11
    assert run["completion_tokens"] == 5
    assert len(run["request_fingerprint"]) == 64
    assert run["config_revision_id"] == colleague["revision"]["id"]

    detail = client.get(f"/api/v1/model-runs/{run['id']}")
    assert detail.status_code == 200, detail.text
    assert detail.json()["run"]["id"] == run["id"]
    assert fake.calls[0]["messages"][0]["content"] == "hi"


def test_complete_timeout_is_journaled(client: TestClient):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"], model_id="slow")
    colleague = _create_colleague(client, csrf, config["id"])

    response = _complete(client, csrf, colleague["id"])
    assert response.status_code == 503, response.text
    assert response.json()["reason_code"] == "model_unavailable"

    runs = client.get("/api/v1/model-runs").json()["runs"]
    assert len(runs) == 1
    assert runs[0]["status"] == "timeout"
    assert runs[0]["error_code"] == "timeout"


def test_provider_error_is_journaled(client: TestClient):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"], model_id="broken")
    colleague = _create_colleague(client, csrf, config["id"])

    response = _complete(client, csrf, colleague["id"])
    assert response.status_code == 503, response.text

    runs = client.get("/api/v1/model-runs").json()["runs"]
    assert runs[0]["status"] == "error"
    assert runs[0]["error_code"] == "http_500"


def test_budget_rejection_blocks_call_and_records_run(
    client: TestClient, fake: FakeOpenAI
):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    config = _create_config(
        client, csrf, provider["id"], cost_input=1.0, cost_output=1.0
    )
    colleague = _create_colleague(client, csrf, config["id"])

    budget = client.put(
        "/api/v1/budget",
        json={"limit_amount": 0.000001, "currency": "USD"},
        headers={"X-CSRF-Token": csrf},
    )
    assert budget.status_code == 200, budget.text

    response = _complete(client, csrf, colleague["id"])
    assert response.status_code == 409, response.text
    assert response.json()["reason_code"] == "budget_exceeded"
    assert fake.calls == []

    runs = client.get("/api/v1/model-runs").json()["runs"]
    assert runs[0]["status"] == "blocked"
    assert runs[0]["error_code"] == "budget_exceeded"

    unchanged = client.get("/api/v1/budget").json()["budget"]
    assert Decimal(unchanged["spent_amount"]) == Decimal("0")


def test_budget_reserves_then_settles_actual_cost(
    client: TestClient, fake: FakeOpenAI
):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    config = _create_config(
        client, csrf, provider["id"], cost_input=0.001, cost_output=0.002
    )
    colleague = _create_colleague(client, csrf, config["id"])
    client.put(
        "/api/v1/budget",
        json={"limit_amount": 1.0, "currency": "USD"},
        headers={"X-CSRF-Token": csrf},
    )

    response = _complete(client, csrf, colleague["id"])
    assert response.status_code == 200, response.text
    run = response.json()["run"]
    expected = (Decimal(11) / 1000 * Decimal("0.001")) + (
        Decimal(5) / 1000 * Decimal("0.002")
    )
    assert Decimal(run["cost_amount"]) == expected

    budget = client.get("/api/v1/budget").json()["budget"]
    assert Decimal(budget["spent_amount"]) == expected


def test_revisions_are_append_only_and_switch_active_model(client: TestClient):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    first = _create_config(client, csrf, provider["id"], model_id="model-a")
    second = _create_config(client, csrf, provider["id"], model_id="model-b")
    colleague = _create_colleague(client, csrf, first["id"])

    response = client.post(
        f"/api/v1/colleagues/{colleague['id']}/revisions",
        json={
            "persona_text": "You are Alice v2.",
            "model_config_id": second["id"],
            "max_tokens": 128,
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    revision = response.json()["revision"]
    assert revision["revision_number"] == 2

    current = client.get(f"/api/v1/colleagues/{colleague['id']}").json()["colleague"]
    assert current["id"] == colleague["id"]
    assert current["revision"]["revision_number"] == 2
    assert current["revision"]["model_config_id"] == second["id"]
    assert current["revision"]["persona_text"] == "You are Alice v2."

    revisions = client.get(
        f"/api/v1/colleagues/{colleague['id']}/revisions"
    ).json()["revisions"]
    assert [r["revision_number"] for r in revisions] == [2, 1]


def test_revision_rows_cannot_be_updated(engine, client: TestClient):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])
    _create_colleague(client, csrf, config["id"])

    with engine.begin() as connection:
        with pytest.raises(DBAPIError):
            connection.execute(
                text("UPDATE colleague_revision SET max_tokens = 1")
            )


def test_non_admin_cannot_manage_gateway(client: TestClient):
    csrf, _ = _bootstrap(client)
    created = client.post(
        "/api/v1/participants",
        json={
            "handle": OTHER_HANDLE,
            "display_name": "Other",
            "email": OTHER_EMAIL,
            "password": OTHER_PASSWORD,
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert created.status_code == 201, created.text

    other_csrf = _login(client, email=OTHER_EMAIL, password=OTHER_PASSWORD)
    response = client.post(
        "/api/v1/model-providers",
        json={"name": "Nope", "base_url": FAKE_BASE_URL},
        headers={"X-CSRF-Token": other_csrf},
    )
    assert response.status_code == 403, response.text


def test_run_journal_is_scoped_to_project_members(client: TestClient):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])
    colleague = _create_colleague(client, csrf, config["id"])
    private_run = _complete(client, csrf, colleague["id"]).json()["run"]

    project = client.post(
        "/api/v1/projects",
        json={"slug": "alpha", "name": "Alpha"},
        headers={"X-CSRF-Token": csrf},
    ).json()["project"]
    shared_run = _complete(
        client, csrf, colleague["id"], project_id=project["id"]
    ).json()["run"]

    created = client.post(
        "/api/v1/participants",
        json={
            "handle": OTHER_HANDLE,
            "display_name": "Other",
            "email": OTHER_EMAIL,
            "password": OTHER_PASSWORD,
        },
        headers={"X-CSRF-Token": csrf},
    )
    other_id = created.json()["participant"]["id"]
    client.post(
        f"/api/v1/projects/{project['id']}/members",
        json={"participant_id": other_id, "role": "member"},
        headers={"X-CSRF-Token": csrf},
    )
    client.cookies.clear()
    _login(client, email=OTHER_EMAIL, password=OTHER_PASSWORD)

    visible = client.get("/api/v1/model-runs").json()
    assert {r["id"] for r in visible["runs"]} == {shared_run["id"]}
    assert client.get(f"/api/v1/model-runs/{private_run['id']}").status_code == 404
    assert client.get(f"/api/v1/model-runs/{shared_run['id']}").status_code == 200


def test_non_admin_provider_list_forbidden_and_runs_scoped(client: TestClient):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])
    colleague = _create_colleague(client, csrf, config["id"])
    private_run = _complete(client, csrf, colleague["id"]).json()["run"]

    project = client.post(
        "/api/v1/projects",
        json={"slug": "beta", "name": "Beta"},
        headers={"X-CSRF-Token": csrf},
    ).json()["project"]
    shared_run = _complete(
        client, csrf, colleague["id"], project_id=project["id"]
    ).json()["run"]

    created = client.post(
        "/api/v1/participants",
        json={
            "handle": OTHER_HANDLE,
            "display_name": "Other",
            "email": OTHER_EMAIL,
            "password": OTHER_PASSWORD,
        },
        headers={"X-CSRF-Token": csrf},
    )
    other_id = created.json()["participant"]["id"]
    client.post(
        f"/api/v1/projects/{project['id']}/members",
        json={"participant_id": other_id, "role": "member"},
        headers={"X-CSRF-Token": csrf},
    )
    client.cookies.clear()
    _login(client, email=OTHER_EMAIL, password=OTHER_PASSWORD)

    forbidden = client.get("/api/v1/model-providers")
    assert forbidden.status_code == 403, forbidden.text
    assert (
        forbidden.json()["detail"] == "instance administrator role required"
    )

    visible = client.get("/api/v1/model-runs").json()
    assert {r["id"] for r in visible["runs"]} == {shared_run["id"]}
    assert private_run["id"] not in {r["id"] for r in visible["runs"]}


def _create_config_unknown(
    client: TestClient, csrf: str, provider_id: str
) -> dict:
    response = client.post(
        "/api/v1/model-configs",
        json={
            "provider_id": provider_id,
            "model_id": MODEL,
            "display_name": MODEL,
            "cost_input_per_1k": None,
            "cost_output_per_1k": None,
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["config"]


def test_unknown_price_blocks_call_and_records_cost_unknown(
    client: TestClient, fake: FakeOpenAI
):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    config = _create_config_unknown(client, csrf, provider["id"])
    assert config["cost_input_per_1k"] is None
    colleague = _create_colleague(client, csrf, config["id"])

    response = _complete(client, csrf, colleague["id"])
    assert response.status_code == 409, response.text
    assert response.json()["reason_code"] == "cost_unknown"
    assert fake.calls == []

    runs = client.get("/api/v1/model-runs").json()["runs"]
    assert runs[0]["status"] == "blocked"
    assert runs[0]["error_code"] == "cost_unknown"
    assert runs[0]["cost_unknown"] is True


def test_provider_can_allow_unknown_price_with_a_reserve(
    client: TestClient, fake: FakeOpenAI
):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    patched = client.patch(
        f"/api/v1/model-providers/{provider['id']}",
        json={"allow_unknown_cost": True, "unknown_cost_reserve": 0.05},
        headers={"X-CSRF-Token": csrf},
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["provider"]["allow_unknown_cost"] is True
    client.put(
        "/api/v1/budget",
        json={"limit_amount": 1.0, "currency": "USD"},
        headers={"X-CSRF-Token": csrf},
    )
    config = _create_config_unknown(client, csrf, provider["id"])
    colleague = _create_colleague(client, csrf, config["id"])

    response = _complete(client, csrf, colleague["id"])
    assert response.status_code == 200, response.text
    run = response.json()["run"]
    assert run["cost_unknown"] is True
    assert run["cost_amount"] is None
    assert len(fake.calls) == 1
    budget = client.get("/api/v1/budget").json()["budget"]
    assert Decimal(budget["spent_amount"]) == Decimal("0.05")


def test_https_private_and_metadata_targets_are_rejected_without_allowlist(
    client: TestClient,
):
    csrf, _ = _bootstrap(client)
    for base_url in ("https://10.0.0.1/v1", "https://169.254.169.254/v1"):
        response = client.post(
            "/api/v1/model-providers",
            json={"name": "Private", "base_url": base_url},
            headers={"X-CSRF-Token": csrf},
        )
        assert response.status_code == 422, response.text
        assert response.json()["reason_code"] == "invalid_base_url"
