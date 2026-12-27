"""Integration tests for the Model Gateway (ТЗ-03 stage 1).

Covers provider/key handling, egress validation, connection testing, run
journaling for success/timeout/error, budget reservation and rejection,
append-only colleague revisions, admin-only mutation and project isolation of
the run journal. Requires a real PostgreSQL (``APPTREK_IT=1``); the provider is
a local ``httpx.MockTransport`` so no network is used.
"""

import json
import pathlib
import socket
import ssl
import uuid
from datetime import datetime, timedelta
from decimal import Decimal

import httpx
import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, text
from sqlalchemy.exc import DBAPIError

from app.config import Settings
from app.main import create_app
from app.services import gateway as gateway_service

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

    def __init__(
        self,
        *,
        models_status: int = 200,
        models_data: list | None = None,
        models_body: dict | None = None,
    ) -> None:
        self.calls: list[dict] = []
        self.headers: list[dict] = []
        self.requests: list[httpx.Request] = []
        self.models_status = models_status
        self.models_body = models_body
        self.models_data = (
            models_data if models_data is not None else [{"id": MODEL}, {"id": "m2"}]
        )

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.headers.append(
            {key: value for key, value in request.headers.items()}
        )
        self.requests.append(request)
        if request.method == "GET":
            if self.models_body is not None:
                return httpx.Response(self.models_status, json=self.models_body)
            return httpx.Response(
                self.models_status, json={"data": self.models_data}
            )
        payload = json.loads(request.content)
        self.calls.append(payload)
        model = payload.get("model")
        if model == "slow":
            raise httpx.ReadTimeout("slow provider", request=request)
        if model == "broken":
            return httpx.Response(500, json={"error": {"message": "boom"}})
        if model == "unknown-model":
            return httpx.Response(
                400,
                json={
                    "error": {
                        "code": "1211",
                        "message": "Unknown Model, please check the model code.",
                    }
                },
            )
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


CONNECTION_CHECK_KEYS = {
    "ok", "method", "latency_ms", "error_code", "error_detail",
    "models_discovered", "checked_at",
}


def _check(client: TestClient, provider: dict, csrf: str, **body) -> dict:
    response = client.post(
        f"/api/v1/model-providers/{provider['id']}/test",
        json=body,
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 200, response.text
    return response.json()


def test_connection_test_does_not_write_a_run(client: TestClient, fake: FakeOpenAI):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    _create_config(client, csrf, provider["id"])

    body = _check(client, provider, csrf)
    assert set(body) == CONNECTION_CHECK_KEYS
    assert (body["ok"], body["method"], body["error_code"], body["error_detail"]) == (
        True, "models_list", None, None,
    )
    assert body["models_discovered"] == 2
    assert body["latency_ms"] >= 0
    assert datetime.fromisoformat(body["checked_at"]).utcoffset() == timedelta(0)

    # One catalog request even though an enabled model exists: nothing is generated.
    assert [(r.method, r.url.path) for r in fake.requests] == [("GET", "/v1/models")]
    assert fake.requests[0].content == b""
    assert fake.calls == []

    runs = client.get("/api/v1/model-runs").json()
    assert runs["total"] == 0


@pytest.mark.parametrize(
    "status, code",
    [
        (400, "http_400"),
        (401, "auth_failed"),
        (403, "access_denied"),
        (404, "free_check_unavailable"),
        (405, "free_check_unavailable"),
        (501, "free_check_unavailable"),
        (429, "rate_limited"),
        (500, "http_500"),
        (502, "http_502"),
        (503, "http_503"),
    ],
)
def test_connection_check_classifies_the_catalog_status(
    client: TestClient, status: int, code: str
):
    custom = FakeOpenAI(models_status=status, models_body={"error": {"message": "x" * 500}})
    client.app.state.gateway_transport = httpx.MockTransport(custom.handler)
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)

    body = _check(client, provider, csrf)

    assert (body["ok"], body["error_code"]) == (False, code)
    assert body["error_detail"] is None and body["models_discovered"] is None
    assert len(custom.requests) == 1 and custom.calls == []


@pytest.mark.parametrize(
    "failure, code",
    [
        (httpx.ReadTimeout, "timeout"),
        (httpx.ConnectTimeout, "connect_timeout"),
        (httpx.ConnectError, "connection_failed"),
        (httpx.ProxyError, "proxy_error"),
    ],
)
def test_connection_check_classifies_transport_failures(
    client: TestClient, failure, code: str
):
    def serve(request: httpx.Request) -> httpx.Response:
        raise failure("synthetic", request=request)

    client.app.state.gateway_transport = httpx.MockTransport(serve)
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)

    body = _check(client, provider, csrf)

    assert (body["ok"], body["error_code"], body["error_detail"]) == (False, code, None)
    assert body["models_discovered"] is None and body["method"] == "models_list"


@pytest.mark.parametrize(
    "cause, code",
    [(ssl.SSLError("synthetic"), "tls_error"), (socket.gaierror(8, "synthetic"), "dns_error")],
)
def test_connection_check_names_tls_and_dns_failures(client: TestClient, cause, code: str):
    def serve(request: httpx.Request) -> httpx.Response:
        try:
            raise cause
        except Exception as exc:
            raise httpx.ConnectError("synthetic", request=request) from exc

    client.app.state.gateway_transport = httpx.MockTransport(serve)
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)

    body = _check(client, provider, csrf)

    assert (body["ok"], body["error_code"]) == (False, code)


@pytest.mark.parametrize(
    "catalog, count",
    [
        ({"data": [{"id": "a"}, {"id": " a "}, {"id": "b"}, {"slug": "c"}, "junk", 5]}, 3),
        ({"data": [{"id": ""}, {"id": "x" * 256}, {"id": None}]}, 0),
        ({"models": [{"slug": "gpt-a", "visibility": "list"}, {"slug": "gpt-b"}]}, 2),
        ({"data": None, "models": [{"slug": "z"}]}, 1),
    ],
)
def test_connection_check_counts_unique_ids_in_both_catalog_shapes(
    client: TestClient, catalog: dict, count: int
):
    client.app.state.gateway_transport = httpx.MockTransport(
        lambda request: httpx.Response(200, json=catalog)
    )
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)

    body = _check(client, provider, csrf)

    assert (body["ok"], body["models_discovered"], body["error_code"]) == (True, count, None)


@pytest.mark.parametrize(
    "payload",
    [b"not json", b"", b'{"object":"list"}', b'{"data":null}', b"[1, 2]", b'{"data": {"id": "x"}}'],
)
def test_connection_check_rejects_an_unreadable_catalog(
    client: TestClient, payload: bytes
):
    client.app.state.gateway_transport = httpx.MockTransport(
        lambda request: httpx.Response(200, content=payload, headers={"content-type": "application/json"})
    )
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)

    body = _check(client, provider, csrf)

    assert (body["ok"], body["error_code"], body["models_discovered"]) == (
        False, "invalid_response", None,
    )


def test_connection_check_refuses_model_selection_in_the_body(
    client: TestClient, fake: FakeOpenAI
):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    headers = {"X-CSRF-Token": csrf}
    for body in ({"model_id": MODEL}, {"discover_only": True}):
        for endpoint in (f"/api/v1/model-providers/{provider['id']}/test",
                         "/api/v1/model-providers/test"):
            rejected = client.post(
                endpoint, json={**body, "base_url": FAKE_BASE_URL}, headers=headers
            )
            assert rejected.status_code == 422, rejected.text
            assert rejected.json() == {"detail": "invalid_request"}
    assert fake.requests == []

    # An absent body means the same as an empty one.
    assert client.post(
        f"/api/v1/model-providers/{provider['id']}/test", headers=headers
    ).json()["ok"] is True


def test_draft_connection_test_uses_form_values_and_saves_nothing(
    client: TestClient, fake: FakeOpenAI, engine
):
    csrf, _ = _bootstrap(client)
    response = client.post(
        "/api/v1/model-providers/test",
        json={
            "base_url": FAKE_BASE_URL,
            "api_key": "draft-key-123",
            "timeout_seconds": 30,
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["ok"] is True
    assert body["error_code"] is None
    assert body["latency_ms"] >= 0
    assert body["models_discovered"] == 2
    # The draft key reaches the provider's catalog; no model is pinged.
    assert fake.headers[0].get("authorization") == "Bearer draft-key-123"
    assert [(r.method, r.url.path) for r in fake.requests] == [("GET", "/v1/models")]
    assert fake.calls == []
    # The draft key leaks neither through the response nor through the audit.
    assert "draft-key-123" not in json.dumps(body)
    with engine.begin() as connection:
        rows = connection.execute(
            text(
                "select details from audit_event "
                "where action = 'model.provider.test'"
            )
        ).fetchall()
    assert rows
    for (details,) in rows:
        assert "draft-key-123" not in json.dumps(details)

    providers = client.get("/api/v1/model-providers").json()["providers"]
    assert providers == []
    runs = client.get("/api/v1/model-runs").json()
    assert runs["total"] == 0


def test_draft_connection_test_with_provider_reuses_saved_key(
    client: TestClient, fake: FakeOpenAI, engine
):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf, api_key="saved-key-xyz")

    response = client.post(
        "/api/v1/model-providers/test",
        json={
            "base_url": provider["base_url"],
            "provider_id": provider["id"],
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["ok"] is True
    assert fake.headers[0].get("authorization") == "Bearer saved-key-xyz"
    assert [(r.method, r.url.path) for r in fake.requests] == [("GET", "/v1/models")]
    assert "saved-key-xyz" not in json.dumps(body)
    with engine.begin() as connection:
        rows = connection.execute(
            text(
                "select details from audit_event "
                "where action = 'model.provider.test'"
            )
        ).fetchall()
    assert rows
    for (details,) in rows:
        assert "saved-key-xyz" not in json.dumps(details)


@pytest.mark.parametrize(
    "base_url",
    ["http://evil.example.com/v1", "file:///etc/passwd"],
)
def test_draft_connection_test_rejects_bad_base_url(
    client: TestClient, base_url: str
):
    csrf, _ = _bootstrap(client)
    response = client.post(
        "/api/v1/model-providers/test",
        json={"base_url": base_url},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 422, response.text
    assert response.json()["reason_code"] == "invalid_base_url"


def test_draft_connection_test_requires_csrf(client: TestClient):
    csrf, _ = _bootstrap(client)
    response = client.post(
        "/api/v1/model-providers/test",
        json={"base_url": FAKE_BASE_URL},
    )
    assert response.status_code == 403, response.text
    assert response.json()["detail"] == "csrf token missing"


def test_connection_error_detail_is_returned_and_audited(
    client: TestClient, engine
):
    custom = FakeOpenAI(models_status=401, models_body={"error": {
        "message": "Incorrect API key provided: secret-key-zai",
        "type": "invalid_request_error", "code": "invalid_api_key"}})
    client.app.state.gateway_transport = httpx.MockTransport(custom.handler)
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf, api_key="secret-key-zai")
    response = client.post(
        f"/api/v1/model-providers/{provider['id']}/test",
        json={},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["ok"] is False
    assert body["error_code"] == "auth_failed"
    assert body["error_detail"] == "Invalid API key"
    op = response.headers["X-Operation-ID"]
    history = client.get("/api/v1/logs?operation="+op)
    assert history.status_code == 200, history.text
    assert history.json()["items"][0]["code"] == "auth_failed"
    filtered = client.get("/api/v1/logs", params={"provider": provider["id"], "stage":"provider_test"})
    assert filtered.status_code == 200 and filtered.json()["items"][0]["operation"] == op
    assert "secret-key-zai" not in history.text and "Invalid API key" not in history.text
    assert len(body["error_detail"]) <= 300
    # The provider key leaks neither through the response nor through the audit.
    assert "secret-key-zai" not in json.dumps(body)
    with engine.begin() as connection:
        rows = connection.execute(
            text(
                "select result, details from audit_event "
                "where action = 'model.provider.test'"
            )
        ).fetchall()
    assert rows
    for result, details in rows:
        assert result == "deny"
        assert set(details) == {"ok", "method", "error_code", "error_detail", "egress_address"}
        assert (details["ok"], details["method"], details["error_code"]) == (
            False, "models_list", "auth_failed")
        assert details["error_detail"] == "Invalid API key"
        assert "secret-key-zai" not in json.dumps(details)


def test_ping_picks_no_model_reported_by_models_endpoint(
    client: TestClient, fake: FakeOpenAI
):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    # No ModelConfig rows exist for this provider.
    body = _check(client, provider, csrf)
    assert body["ok"] is True
    assert body["error_code"] is None
    # The catalog is read, never used to choose a model for a hidden ping.
    assert fake.calls == []
    assert body["models_discovered"] == 2


def test_connection_check_accepts_an_empty_catalog(client: TestClient):
    custom = FakeOpenAI(models_data=[])
    client.app.state.gateway_transport = httpx.MockTransport(custom.handler)
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    body = _check(client, provider, csrf)
    assert body["ok"] is True
    assert body["error_code"] is None
    assert custom.calls == []
    assert body["models_discovered"] == 0


def test_connection_check_reports_the_status_of_a_failing_catalog(client: TestClient):
    custom = FakeOpenAI(models_status=500)
    client.app.state.gateway_transport = httpx.MockTransport(custom.handler)
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    body = _check(client, provider, csrf)
    assert body["ok"] is False
    assert body["error_code"] == "http_500"
    assert custom.calls == []
    assert body["models_discovered"] is None


def test_draft_connection_test_returns_error_detail_and_audits_it(
    client: TestClient, engine
):
    custom = FakeOpenAI(models_status=403, models_body={"error": {
        "message": "Permission denied for key fixture-secret"}})
    client.app.state.gateway_transport = httpx.MockTransport(custom.handler)
    csrf, _ = _bootstrap(client)
    response = client.post(
        "/api/v1/model-providers/test",
        json={
            "base_url": FAKE_BASE_URL,
            "api_key": "fixture-secret",
            "timeout_seconds": 30,
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["ok"] is False
    assert body["error_code"] == "access_denied"
    assert body["error_detail"] == "Permission denied"
    assert custom.calls == []
    with engine.begin() as connection:
        rows = connection.execute(
            text(
                "select details from audit_event "
                "where action = 'model.provider.test'"
            )
        ).fetchall()
    assert rows
    for (details,) in rows:
        assert details["error_detail"] == "Permission denied"
        assert "fixture-secret" not in json.dumps(details)


def test_refresh_models_adds_disabled_configs_and_is_idempotent(
    client: TestClient, fake: FakeOpenAI, engine
):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf, api_key="refresh-secret-key")

    response = client.post(
        f"/api/v1/model-providers/{provider['id']}/refresh-models",
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["ok"] is True
    assert body["error_code"] is None
    assert body["models_discovered"] == 2
    assert body["created"] == 2

    with engine.begin() as connection:
        rows = connection.execute(
            text(
                "select model_id, display_name, is_enabled, is_default, "
                "cost_input_per_1k from model_config "
                "where provider_id = :pid order by model_id"
            ),
            {"pid": provider["id"]},
        ).fetchall()
    assert [(r[0], r[1], r[2], r[3], r[4]) for r in rows] == [
        ("m2", "m2", False, False, None),
        (MODEL, MODEL, False, False, None),
    ]

    with engine.begin() as connection:
        audits = connection.execute(
            text(
                "select result, details from audit_event "
                "where action = 'model.provider.refresh_models'"
            )
        ).fetchall()
    assert audits
    for result, details in audits:
        assert result == "allow"
        assert details["created"] == 2
        assert details["models_discovered"] == 2
        assert "refresh-secret-key" not in json.dumps(details)

    # Idempotent: a second refresh creates nothing new.
    second = client.post(
        f"/api/v1/model-providers/{provider['id']}/refresh-models",
        headers={"X-CSRF-Token": csrf},
    )
    assert second.status_code == 200, second.text
    second_body = second.json()
    assert second_body["ok"] is True
    assert second_body["created"] == 0
    assert second_body["models_discovered"] == 2
    with engine.begin() as connection:
        count = connection.execute(
            text("select count(*) from model_config where provider_id = :pid"),
            {"pid": provider["id"]},
        ).scalar_one()
    assert count == 2


def test_refresh_models_preserves_existing_config_state(
    client: TestClient, fake: FakeOpenAI, engine
):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])
    patched = client.patch(
        f"/api/v1/model-configs/{config['id']}",
        json={
            "display_name": "My Model",
            "is_default": True,
            "is_enabled": True,
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert patched.status_code == 200, patched.text

    response = client.post(
        f"/api/v1/model-providers/{provider['id']}/refresh-models",
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["ok"] is True
    assert body["models_discovered"] == 2
    assert body["created"] == 1

    configs = client.get("/api/v1/model-configs").json()["configs"]
    by_model = {c["model_id"]: c for c in configs}
    kept = by_model[MODEL]
    assert kept["id"] == config["id"]
    assert kept["is_enabled"] is True
    assert kept["is_default"] is True
    assert kept["display_name"] == "My Model"
    added = by_model["m2"]
    assert added["is_enabled"] is False
    assert added["is_default"] is False


def test_refresh_models_provider_error_is_reported(
    client: TestClient, engine
):
    custom = FakeOpenAI(models_status=500)
    client.app.state.gateway_transport = httpx.MockTransport(custom.handler)
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)

    response = client.post(
        f"/api/v1/model-providers/{provider['id']}/refresh-models",
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["ok"] is False
    assert body["error_code"] == "http_500"
    assert body["created"] == 0
    assert body["models_discovered"] is None

    with engine.begin() as connection:
        count = connection.execute(
            text("select count(*) from model_config where provider_id = :pid"),
            {"pid": provider["id"]},
        ).scalar_one()
        audits = connection.execute(
            text(
                "select result from audit_event "
                "where action = 'model.provider.refresh_models'"
            )
        ).fetchall()
    assert count == 0
    assert [r[0] for r in audits] == ["deny"]


def test_refresh_models_requires_csrf(client: TestClient):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    response = client.post(
        f"/api/v1/model-providers/{provider['id']}/refresh-models",
    )
    assert response.status_code == 403, response.text
    assert response.json()["detail"] == "csrf token missing"


def test_refresh_models_rejects_disabled_provider(client: TestClient):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    patched = client.patch(
        f"/api/v1/model-providers/{provider['id']}",
        json={"is_enabled": False},
        headers={"X-CSRF-Token": csrf},
    )
    assert patched.status_code == 200, patched.text
    response = client.post(
        f"/api/v1/model-providers/{provider['id']}/refresh-models",
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 409, response.text
    assert response.json()["reason_code"] == "provider_disabled"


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


def test_disabled_provider_model_cannot_be_assigned_to_colleague(client: TestClient):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])
    colleague = _create_colleague(client, csrf, config["id"])

    patched = client.patch(
        f"/api/v1/model-providers/{provider['id']}",
        json={"is_enabled": False},
        headers={"X-CSRF-Token": csrf},
    )
    assert patched.status_code == 200, patched.text

    created = client.post(
        "/api/v1/colleagues",
        json={
            "name": "Bob",
            "handle": "bob",
            "role": "developer",
            "persona_text": "You are Bob.",
            "model_config_id": config["id"],
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert created.status_code == 422, created.text
    assert created.json()["reason_code"] == "invalid_model_config"

    revision = client.post(
        f"/api/v1/colleagues/{colleague['id']}/revisions",
        json={
            "persona_text": "You are Alice v2.",
            "model_config_id": config["id"],
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert revision.status_code == 422, revision.text
    assert revision.json()["reason_code"] == "invalid_model_config"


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


@pytest.mark.parametrize("kind", ["openai_compatible", "anthropic_messages", "openai_responses"])
def test_protocol_draft_without_catalog_generates_nothing(client, kind):
    csrf, _ = _bootstrap(client)
    url = "/api/v1/model-providers"
    headers = {"X-CSRF-Token": csrf}
    body = {"kind":kind, "base_url":FAKE_BASE_URL}
    if kind != "openai_compatible":
        assert client.post(url+"/test", json=body, headers=headers).status_code == 422
        body["api_key"] = "fixture-secret"
    seen = []

    def serve(request):
        seen.append(request)
        return httpx.Response(404)

    client.app.state.gateway_transport = httpx.MockTransport(serve)
    result = client.post(url+"/test", json=body, headers=headers)
    # Without a catalog endpoint the free check is unavailable there; no chat
    # request is sent to find out, and the protocol's own headers are used.
    assert result.status_code == 200, result.text
    assert {k: result.json()[k] for k in ("ok", "error_code", "error_detail", "models_discovered")} == {
        "ok": False, "error_code": "free_check_unavailable", "error_detail": None, "models_discovered": None}
    assert [(r.method, r.url.path, r.content) for r in seen] == [("GET", "/v1/models", b"")]
    if kind == "openai_compatible":
        assert "authorization" not in seen[0].headers
    elif kind == "anthropic_messages":
        assert "authorization" not in seen[0].headers
        assert seen[0].headers["x-api-key"] == "fixture-secret"
        assert seen[0].headers["anthropic-version"] == "2023-06-01"
    else:
        assert seen[0].headers["authorization"] == "Bearer fixture-secret"
    created = client.post(url, json={**body,"name":"New"}, headers=headers)
    assert created.status_code == 201 and "fixture-secret" not in created.text
    assert created.json()["provider"]["auth_method"] == ("none" if kind == "openai_compatible" else "api_key")


@pytest.mark.parametrize("kind", ["openai_compatible", "anthropic_messages", "openai_responses"])
def test_catalog_errors_are_safe(client, kind):
    csrf, _ = _bootstrap(client)
    body = {"kind": kind, "base_url": FAKE_BASE_URL, "api_key": "fixture-secret"}
    for status, code in ((401, "auth_failed"), (429, "rate_limited"), (503, "http_503")):
        client.app.state.gateway_transport = httpx.MockTransport(
            lambda request: httpx.Response(status, json={"error": {"message": "fixture-secret"}})
        )
        result = client.post("/api/v1/model-providers/test", json=body,
                             headers={"X-CSRF-Token": csrf})
        assert result.status_code == 200
        assert result.json()["error_code"] == code
        assert result.json()["error_detail"] is None
        assert "fixture-secret" not in result.text


def test_provider_lifecycle_preserves_runs_and_identity(client, fake):
    csrf, _ = _bootstrap(client)
    headers = {"X-CSRF-Token": csrf}
    provider = _create_provider(client, csrf, api_key="fixture-old")
    url = "/api/v1/model-providers/" + provider["id"]
    config = _create_config(client, csrf, provider["id"])
    actor = _create_colleague(client, csrf, config["id"])
    original = _complete(client, csrf, actor["id"]).json()["run"]
    assert fake.headers[-1]["authorization"] == "Bearer fixture-old"
    changed = client.patch(url, headers=headers, json={"name": "Renamed", "api_key": "fixture-next"})
    assert changed.status_code == 200 and "fixture-" not in changed.text
    assert changed.json()["provider"]["name"] == "Renamed"
    assert client.post(url+"/refresh-models", headers=headers).json()["ok"]
    assert client.post(url+"/test", json={}, headers=headers).json()["ok"]
    assert fake.headers[-1]["authorization"] == "Bearer fixture-next"
    assert client.patch(url, json={"is_enabled": False}, headers=headers).status_code == 200
    requests = len(fake.headers)
    for endpoint, payload in (
        (url + "/test", {}),
        ("/api/v1/model-providers/test", {"provider_id": provider["id"], "base_url": FAKE_BASE_URL}),
    ):
        rejected = client.post(endpoint, headers=headers, json=payload)
        assert rejected.status_code == 409
        assert rejected.json()["reason_code"] == "provider_disabled"
    assert len(fake.headers) == requests
    count = len(fake.calls)
    blocked = _complete(client, csrf, actor["id"])
    assert blocked.status_code == 503
    assert blocked.json()["reason_code"] == "model_unavailable"
    assert len(fake.calls) == count
    assert client.delete(url, headers=headers).status_code == 409
    assert client.get("/api/v1/model-runs/"+original["id"]).json()["run"] == original
    assert client.patch(url, json={"is_enabled": True}, headers=headers).status_code == 200
    resumed = _complete(client, csrf, actor["id"]).json()["run"]
    assert resumed["status"] == "ok"
    assert resumed["actual_model_id"] == original["actual_model_id"]
    assert resumed["config_revision_id"] == original["config_revision_id"]


# --- Context and answer limits (§8) ----------------------------------------


def _patch_config(client: TestClient, csrf: str, config_id: str, **patch) -> dict:
    response = client.patch(
        f"/api/v1/model-configs/{config_id}", json=patch, headers={"X-CSRF-Token": csrf}
    )
    assert response.status_code == 200, response.text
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


def _colleague_with_limit(
    client: TestClient, csrf: str, config_id: str, max_tokens: int, handle: str
) -> dict:
    with _legacy_revision_cap(max_tokens):
        response = client.post(
            "/api/v1/colleagues",
            json={
                "name": "Bob",
                "handle": handle,
                "role": "developer",
                "persona_text": "You are Bob.",
                "model_config_id": config_id,
            },
            headers={"X-CSRF-Token": csrf},
        )
    assert response.status_code == 201, response.text
    return response.json()["colleague"]


def _wire_limit(client: TestClient, config: dict, colleague: dict | None = None) -> int | None:
    """The ``max_tokens`` of the request formed for this saved configuration.

    ``None`` means the parameter was omitted and the route chooses its own
    valid volume (LLM-01 §3.6).
    """
    sent: list[dict] = []

    def serve(request: httpx.Request) -> httpx.Response:
        sent.append(json.loads(request.content))
        return httpx.Response(
            200,
            json={
                "model": MODEL,
                "choices": [
                    {"message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}
                ],
                "usage": {"prompt_tokens": 11, "completion_tokens": 2},
            },
        )

    with client.app.state.sessionmaker() as db:
        gateway_service.complete(
            db,
            settings=client.app.state.settings,
            actor_id=None,
            colleague_id=uuid.UUID(colleague["id"]) if colleague else None,
            project_id=None,
            purpose="chat",
            messages=[{"role": "user", "content": "hi"}],
            model_config_id=uuid.UUID(config["id"]),
            transport=httpx.MockTransport(serve),
        )
    assert len(sent) == 1
    return sent[0].get("max_tokens")


def _listed_limits(client: TestClient, config_id: str) -> dict:
    listed = {c["id"]: c for c in client.get("/api/v1/model-configs").json()["configs"]}
    return listed[config_id]["limits"]


def _saved_cap(client, table, row_id, value):
    assert table in ("model_provider", "model_config")
    with client.app.state.engine.begin() as conn:
        conn.execute(text(f"UPDATE {table} SET max_output_tokens=:cap WHERE id=:id"),
                     {"cap": value, "id": row_id})


def test_model_limits_are_returned_with_their_sources(client: TestClient):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    for legacy in [provider]:
        assert legacy["max_output_tokens"] is None
        assert client.patch(f"/api/v1/model-providers/{legacy['id']}", json={"max_output_tokens": 1024},
                            headers={"X-CSRF-Token": csrf}).status_code == 422
        _saved_cap(client, "model_provider", legacy["id"], 1024)
    response = client.post(
        "/api/v1/model-configs",
        json={
            "provider_id": provider["id"],
            "model_id": "wide",
            "display_name": "Wide",
            "context_window": 131072,
            "context_window_declared": 200000,
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    config = response.json()["config"]
    assert (config["context_window"], config["context_window_declared"]) == (131072, 200000)
    _saved_cap(client, "model_config", config["id"], 4096)
    config = _patch_config(client, csrf, config["id"], context_window=131072)
    assert config["max_output_tokens"] == 4096
    # LLM-01 §3.2: only the minimal working reserve is kept, capped by the
    # model ceiling; the passport maximum is not reserved from the prompt.
    assert config["limits"] == {
        "declared": 200000,
        "chosen": 131072,
        "system_limit": None,
        "reserve_floor": 512,
        "reserve": 512,
        "effective_context": 131072,
        "effective_prompt": 131072 - 512,
        "limited_by": "model",
        "max_output": {"model": 4096, "provider": 1024, "colleague": None, "effective": 1024},
    }

    plain = _create_config(client, csrf, provider["id"])
    # An unknown maximum and an unset answer limit are reported as unknown, never as 8192/1024.
    assert (plain["context_window_declared"], plain["max_output_tokens"]) == (None, None)
    assert plain["limits"]["declared"] is None
    assert plain["limits"]["max_output"] == {
        "model": None, "provider": 1024, "colleague": None, "effective": 1024,
    }

    narrow = _patch_config(client, csrf, config["id"], context_window=4096)
    assert narrow["context_window_declared"] == 200000
    assert (narrow["limits"]["effective_context"], narrow["limits"]["effective_prompt"]) == (
        4096, 4096 - 512,
    )
    assert narrow["limits"]["limited_by"] == "model"

    # Any positive integer is kept as is: no rounding to a scale step.
    exact = _patch_config(client, csrf, config["id"], context_window=100000)
    assert exact["context_window"] == exact["limits"]["chosen"] == 100000
    assert _listed_limits(client, config["id"]) == exact["limits"]

    unknown = _patch_config(
        client, csrf, plain["id"], context_window=272000, context_window_declared=None
    )
    assert unknown["limits"]["declared"] is None
    assert (unknown["limits"]["chosen"], unknown["limits"]["effective_context"]) == (
        272000, 272000,
    )
    assert unknown["limits"]["limited_by"] == "model"

    cleared = _patch_config(
        client, csrf, config["id"], context_window_declared=None, max_output_tokens=None
    )
    assert (cleared["context_window_declared"], cleared["max_output_tokens"]) == (None, None)

    # A window no larger than the reserve leaves no prompt budget, never a negative one.
    tiny = _patch_config(client, csrf, plain["id"], context_window=512)
    assert (tiny["limits"]["effective_context"], tiny["limits"]["effective_prompt"]) == (512, 0)
    tinier = _patch_config(client, csrf, plain["id"], context_window=100)
    assert (tinier["limits"]["effective_context"], tinier["limits"]["effective_prompt"]) == (
        100, 0,
    )


def test_catalog_completeness_and_runtime_cap(client):
    csrf, _ = _bootstrap(client)
    headers = {"X-CSRF-Token": csrf}
    provider = _create_provider(client, csrf)
    url = f"/api/v1/model-providers/{provider['id']}/refresh-models"
    items = [{"id": str(i)} for i in range(5)]
    items[0].update(context_length=872000, max_output_tokens=8192)

    def sync(data, **meta):
        client.app.state.gateway_transport = httpx.MockTransport(
            lambda request: httpx.Response(200, json={"data": data, **meta}))
        return client.post(url, headers=headers).json()

    def rows():
        return {r["model_id"]: r for r in client.get("/api/v1/model-configs").json()["configs"]}

    assert sync(items)["created"] == 5
    initial = rows()["0"]
    assert initial["context_window"] == initial["context_window_declared"] == 872000
    assert initial["limits"]["max_output"]["effective"] == 8192
    path = "/api/v1/model-configs/" + initial["id"]
    assert client.patch(path, json={"context_window": 900000}, headers=headers).status_code == 422
    _patch_config(client, csrf, initial["id"], context_window_declared=900000, is_enabled=True)
    assert sync(items[:4], has_more=True)["created"] == 0
    assert rows()["4"]["catalog_present"] is True
    items[0]["meta"] = {"n_ctx": 65536}
    for _ in range(2):
        result = sync(items[:4])
        assert (result["models_discovered"], result["created"]) == (4, 0)
    current = rows()
    assert len(current) == 5 and not current["4"]["catalog_present"]
    assert current["0"]["is_enabled"] and current["0"]["manual_context"]
    assert current["0"]["context_window_declared"] == 900000
    assert current["0"]["context_window"] == 872000
    assert current["0"]["limits"]["effective_context"] == 65536
    assert client.patch(path, json={"context_window": 65537}, headers=headers).status_code == 422


def test_model_limits_reject_invalid_values(client: TestClient):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    headers = {"X-CSRF-Token": csrf}
    base = {"provider_id": provider["id"], "model_id": "wide", "display_name": "Wide"}
    url = "/api/v1/model-configs"
    for field, value in (
        ("context_window", 0),
        ("context_window_declared", 0),
        ("context_window_declared", -1),
        ("max_output_tokens", 0),
        ("max_output_tokens", -5),
    ):
        created = client.post(url, json={**base, field: value}, headers=headers)
        assert created.status_code == 422, created.text
        assert created.json()["detail"][0]["loc"] == ["body", field]
    exceeds = client.post(
        url,
        json={**base, "context_window": 131072, "context_window_declared": 65536},
        headers=headers,
    )
    assert exceeds.status_code == 422, exceeds.text
    assert exceeds.json()["reason_code"] == "context_exceeds_declared"
    assert client.get(url).json()["configs"] == []

    config = _create_config(client, csrf, provider["id"], model_id="wide")
    config_url = f"{url}/{config['id']}"
    for field, value in (
        ("context_window", 0),
        ("context_window_declared", 0),
        ("max_output_tokens", -5),
    ):
        rejected = client.patch(config_url, json={field: value}, headers=headers)
        assert rejected.status_code == 422, rejected.text
        assert rejected.json()["detail"][0]["loc"] == ["body", field]
    _patch_config(
        client, csrf, config["id"], context_window=65536, context_window_declared=65536
    )
    # Raising the chosen window above the declared maximum is refused...
    rejected = client.patch(config_url, json={"context_window": 65537}, headers=headers)
    assert rejected.status_code == 422, rejected.text
    assert rejected.json()["reason_code"] == "context_exceeds_declared"
    # ...and so is lowering the declared maximum below the chosen window.
    rejected = client.patch(config_url, json={"context_window_declared": 32768}, headers=headers)
    assert rejected.status_code == 422, rejected.text
    assert rejected.json()["reason_code"] == "context_exceeds_declared"
    current = client.get(url).json()["configs"][0]
    assert (current["context_window"], current["context_window_declared"]) == (65536, 65536)

    # A patch is judged by its result: both values may move together.
    moved = _patch_config(
        client, csrf, config["id"], context_window=100000, context_window_declared=100000
    )
    assert (moved["context_window"], moved["context_window_declared"]) == (100000, 100000)
    moved = _patch_config(
        client, csrf, config["id"], context_window=1048576, context_window_declared=1048576
    )
    assert moved["limits"]["chosen"] == 1048576 and moved["limits"]["limited_by"] == "model"


def test_model_limits_follow_the_bound_colleague_without_per_row_queries(
    client: TestClient,
):
    csrf, _ = _bootstrap(client)
    providers = [_create_provider(client, csrf, name=f"P{index}") for index in range(3)]
    for legacy in providers:
        assert legacy["max_output_tokens"] is None
        assert client.patch(f"/api/v1/model-providers/{legacy['id']}", json={"max_output_tokens": 1024},
                            headers={"X-CSRF-Token": csrf}).status_code == 422
        _saved_cap(client, "model_provider", legacy["id"], 1024)
    configs = [
        _create_config(client, csrf, provider["id"], model_id=f"m-{outer}-{inner}")
        for outer, provider in enumerate(providers)
        for inner in range(3)
    ]
    _colleague_with_limit(client, csrf, configs[0]["id"], 64, "alice")
    _colleague_with_limit(client, csrf, configs[4]["id"], 512, "bob")

    statements: list[str] = []
    engine = client.app.state.engine

    def record(connection, cursor, statement, parameters, context, many) -> None:
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", record)
    try:
        response = client.get("/api/v1/model-configs")
    finally:
        event.remove(engine, "before_cursor_execute", record)
    assert response.status_code == 200, response.text
    limits = {config["id"]: config["limits"] for config in response.json()["configs"]}

    assert limits[configs[0]["id"]]["max_output"] == {
        "model": None, "provider": 1024, "colleague": 64, "effective": 64,
    }
    assert limits[configs[4]["id"]]["max_output"] == {
        "model": None, "provider": 1024, "colleague": 512, "effective": 512,
    }
    assert limits[configs[8]["id"]]["max_output"] == {
        "model": None, "provider": 1024, "colleague": None, "effective": 1024,
    }
    # One query per table for the whole list, whatever the number of models.
    for table in ("model_config", "model_provider", "colleague_revision"):
        assert sum(f"FROM {table}" in statement for statement in statements) == 1, table


def test_request_carries_the_effective_answer_limit(client: TestClient):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])
    colleague = _colleague_with_limit(client, csrf, config["id"], 512, "bob")
    provider_url = f"/api/v1/model-providers/{provider['id']}"
    config_url = f"/api/v1/model-configs/{config['id']}"
    headers = {"X-CSRF-Token": csrf}

    def provider_cap(value: int) -> None:
        _saved_cap(client, "model_provider", provider["id"], value)

    def model_cap(value: int | None) -> None:
        _saved_cap(client, "model_config", config["id"], value)

    def chosen(value: int) -> None:
        assert client.patch(config_url, json={"context_window": value}, headers=headers).status_code == 200

    # LLM-01 §3: with no known ceilings the route picks its own valid volume and
    # the parameter is omitted; there is no 8192/1024 or window-fraction default.
    from app.services import output_limits

    probe = [{"role": "user", "content": "hi"}]
    input_tokens = output_limits.estimate_input_tokens(
        "openai_compatible", probe, None, chars_per_token=4
    )
    safety = output_limits.safety_tokens(input_tokens, ratio=0.05, extra=16)
    taken = input_tokens + safety

    assert provider["max_output_tokens"] is None
    assert _wire_limit(client, config) is None
    model_cap(8192)
    # The shared window keeps room for the input and the safety reserve.
    assert _wire_limit(client, config) == 8192 - taken
    model_cap(None)
    provider_cap(1024)
    # provider 1024, model none, colleague none -> 1024
    assert _wire_limit(client, config) == 1024
    # model 4096 -> the provider still cuts at 1024
    model_cap(4096)
    assert _wire_limit(client, config) == 1024
    # provider 8192, model 4096 -> 4096
    provider_cap(8192)
    assert _wire_limit(client, config) == 4096
    # the colleague's own limit: 512
    assert _wire_limit(client, config, colleague) == 512
    # the chosen window caps the answer as well: 4096 - input < 8192
    model_cap(None)
    chosen(4096)
    assert _wire_limit(client, config) == 4096 - taken
    assert _wire_limit(client, config, colleague) == 512
    # a bigger chosen window is bound by the system policy, not by the number entered
    chosen(272000)
    assert _listed_limits(client, config["id"])["limited_by"] == "model"
    assert _wire_limit(client, config) == 8192
    limits = _listed_limits(client, config["id"])["max_output"]
    assert limits == {"model": None, "provider": 8192, "colleague": 512, "effective": 512}
    assert limits["effective"] == _wire_limit(client, config, colleague)


def test_refresh_models_fills_the_declared_context_from_provider_metadata(
    client: TestClient, engine
):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    known = _create_config(client, csrf, provider["id"], model_id="big")
    _patch_config(client, csrf, known["id"], context_window=65536)
    catalog = [
        {"id": "big", "name": "Big", "context_length": 262144},
        {"id": "both", "context_window": 32768, "max_context_window": 131072},
        {"id": "small", "context_length": 4096},
        {"id": "plain"},
    ]
    headers = {"X-CSRF-Token": csrf}
    refresh = f"/api/v1/model-providers/{provider['id']}/refresh-models"
    client.app.state.gateway_transport = httpx.MockTransport(
        lambda request: httpx.Response(200, json={"data": catalog})
    )
    response = client.post(refresh, headers=headers)
    assert response.status_code == 200, response.text
    assert (response.json()["ok"], response.json()["created"]) == (True, 3)

    def by_model() -> dict:
        return {c["model_id"]: c for c in client.get("/api/v1/model-configs").json()["configs"]}

    listed = by_model()
    assert (listed["big"]["context_window_declared"], listed["big"]["context_window"]) == (
        262144, 65536,
    )
    assert listed["both"]["context_window_declared"] == 131072
    assert listed["both"]["runtime_context"] == listed["both"]["context_window"] == 32768
    assert (listed["small"]["context_window_declared"], listed["small"]["context_window"]) == (
        4096, 4096,
    )
    assert (listed["plain"]["context_window_declared"], listed["plain"]["context_window"]) == (
        None, 8192,
    )
    assert listed["big"]["is_enabled"] is True and listed["big"]["is_default"] is False
    for model in ("both", "small", "plain"):
        assert (listed[model]["is_enabled"], listed[model]["is_default"]) == (False, False)
        assert (listed[model]["cost_input_per_1k"], listed[model]["cost_output_per_1k"]) == (
            None, None,
        )

    # The codex catalog shape is read the same way; entries not marked for listing are skipped.
    codex = _create_provider(client, csrf, name="Codex shape")
    client.app.state.gateway_transport = httpx.MockTransport(
        lambda request: httpx.Response(200, json={"models": [
            {"slug": "gpt-a", "display_name": "GPT A", "visibility": "list",
             "max_context_window": 272000},
            {"slug": "gpt-b", "visibility": "hide", "max_context_window": 999999},
            {"slug": "gpt-c", "visibility": "list"},
        ]})
    )
    response = client.post(f"/api/v1/model-providers/{codex['id']}/refresh-models", headers=headers)
    body = response.json()
    assert (body["ok"], body["models_discovered"], body["created"]) == (True, 2, 2)
    listed = by_model()
    assert (listed["gpt-a"]["display_name"], listed["gpt-a"]["context_window_declared"]) == (
        "GPT A", 272000,
    )
    assert (listed["gpt-c"]["display_name"], listed["gpt-c"]["context_window_declared"]) == (
        "gpt-c", None,
    )
    assert "gpt-b" not in listed

    # A second refresh creates nothing; only a changed reported maximum updates a row.
    catalog[0]["context_length"] = 400000
    client.app.state.gateway_transport = httpx.MockTransport(
        lambda request: httpx.Response(200, json={"data": catalog})
    )
    response = client.post(refresh, headers=headers)
    assert (response.json()["ok"], response.json()["created"]) == (True, 0)
    listed = by_model()
    assert (listed["big"]["context_window_declared"], listed["big"]["context_window"]) == (
        400000, 65536,
    )
    assert listed["big"]["is_enabled"] is True
    with engine.begin() as connection:
        assert connection.execute(
            text("select count(*) from model_config where provider_id = :pid"),
            {"pid": provider["id"]},
        ).scalar_one() == 4


# --- Model check (§7, №10) --------------------------------------------------


MODEL_CHECK_KEYS = {
    "ok", "model_id", "provider_id", "config_id", "checked_at", "duration_ms",
    "error_code", "error_detail", "limits",
}
CHECK_SECRET = "fixture-secret-000"


def _serve(status: int, payload):
    """A transport answering ``payload`` (bytes, JSON or an exception class to raise)."""
    def serve(request: httpx.Request) -> httpx.Response:
        if isinstance(payload, type):
            raise payload("synthetic", request=request)
        if isinstance(payload, bytes):
            return httpx.Response(status, content=payload, headers={"content-type": "text/plain"})
        return httpx.Response(status, json=payload)
    return serve


def _check_model(client: TestClient, csrf: str, config_id: str) -> dict:
    response = client.post(
        f"/api/v1/model-configs/{config_id}/check", json={}, headers={"X-CSRF-Token": csrf}
    )
    assert response.status_code == 200, response.text
    return response.json()


def _audits(engine, action: str) -> list:
    with engine.begin() as connection:
        return connection.execute(
            text(
                "select actor_participant_id, target_type, target_id, result, details "
                "from audit_event where action = :action"
            ),
            {"action": action},
        ).fetchall()


@pytest.mark.parametrize(
    "status, payload, code, detail",
    [
        (200, {"choices": [{"message": {"content": "pong"}, "finish_reason": "stop"}]}, None, None),
        (200, {"choices": [{"message": {"content": "pong"}, "finish_reason": "length"}]}, None, None),
        (200, {"choices": [{"message": {"content": "   "}, "finish_reason": "length"}]},
         "limit_exhausted", None),
        (200, {"choices": [{"message": {"content": None, "reasoning_content": "private reasoning"},
                            "finish_reason": "length"}]}, "limit_exhausted", None),
        (200, {"choices": [{"message": {"content": ""}, "finish_reason": "stop"}]}, "empty_response", None),
        (200, {"choices": [{"message": {"content": None}, "finish_reason": "stop"}]}, "empty_response", None),
        (200, b"<html>not an answer</html>", "incompatible_format", None),
        (200, {"object": "list", "data": []}, "incompatible_format", None),
        (200, {"choices": []}, "incompatible_format", None),
        (200, {"choices": ["unexpected"]}, "incompatible_format", None),
        (200, {"choices": [{"text": "no message"}]}, "incompatible_format", None),
        (200, {"choices": [{"message": {"content": [{"type": "text", "text": "a list"}]},
                           "finish_reason": "stop"}]}, "incompatible_format", None),
        (200, {"error": {"message": "private upstream text"}}, "incompatible_format", None),
        (401, {"error": {"message": "Incorrect API key provided: " + CHECK_SECRET, "code": "invalid_api_key"}},
         "access_denied", "Invalid API key"),
        (403, {"error": {"message": "Permission denied for this model"}}, "access_denied", "Permission denied"),
        (429, {"error": {"message": "You exceeded your current quota", "type": "insufficient_quota",
                         "code": "insufficient_quota"}}, "quota_exceeded", "Insufficient quota"),
        (429, {"error": {"code": 1113, "message": "private balance text"}},
         "quota_exceeded", "Insufficient balance"),
        (429, {"error": {"message": "Rate limit exceeded"}}, "rate_limited", "Rate limit exceeded"),
        (429, {"error": {"message": "private throttle text"}}, "rate_limited", None),
        (500, {"error": {"message": "private server text"}}, "http_500", None),
        (404, {"error": {"code": "1211", "message": "private model text"}}, "http_404", "Unknown Model"),
        (503, None, "http_503", None),
    ],
)
def test_model_check_classifies_the_outcome_of_one_request(
    client: TestClient, engine, status: int, payload, code: str | None, detail: str | None
):
    serve = _serve(status, payload)
    seen: list[httpx.Request] = []

    def transport(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return serve(request)

    client.app.state.gateway_transport = httpx.MockTransport(transport)
    csrf, owner = _bootstrap(client)
    provider = _create_provider(client, csrf, api_key=CHECK_SECRET)
    for legacy in [provider]:
        assert legacy["max_output_tokens"] is None
        assert client.patch(f"/api/v1/model-providers/{legacy['id']}", json={"max_output_tokens": 1024},
                            headers={"X-CSRF-Token": csrf}).status_code == 422
        _saved_cap(client, "model_provider", legacy["id"], 1024)
    config = _create_config(client, csrf, provider["id"])

    response = client.post(
        f"/api/v1/model-configs/{config['id']}/check", json={}, headers={"X-CSRF-Token": csrf}
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert set(body) == MODEL_CHECK_KEYS
    assert body["ok"] is (code is None)
    assert (body["error_code"], body["error_detail"]) == (code, detail)
    assert (body["model_id"], body["provider_id"], body["config_id"]) == (
        MODEL, provider["id"], config["id"],
    )
    assert isinstance(body["duration_ms"], int) and body["duration_ms"] >= 0
    assert datetime.fromisoformat(body["checked_at"]).utcoffset() == timedelta(0)
    assert body["limits"]["max_output"]["effective"] == 1024

    # Exactly one request whatever happened (no automatic retry): the saved
    # model, one short message, the fixed answer allowance.
    assert len(seen) == 1
    assert (seen[0].method, seen[0].url.path) == ("POST", "/v1/chat/completions")
    assert json.loads(seen[0].content) == {
        "model": MODEL, "messages": [{"role": "user", "content": "ping"}], "max_tokens": 128,
    }
    # Neither the key nor any provider text (answer, reasoning, error) comes back
    # or reaches the journals.
    for private in (CHECK_SECRET, "pong", "private", "a list", "Incorrect API key"):
        assert private not in response.text
    for tab in ("models", "audit"):
        journal = client.get("/api/v1/logs", params={"tab": tab})
        assert journal.status_code == 200, journal.text
        for private in (CHECK_SECRET, "pong", "private"):
            assert private not in journal.text

    audits = _audits(engine, "model.config.check")
    assert len(audits) == 1
    actor, target_type, target_id, result, details = audits[0]
    assert (actor, target_type, target_id) == (uuid.UUID(owner), "model_config", config["id"])
    assert result == ("allow" if code is None else "deny")
    assert set(details) == {"ok", "error_code", "duration_ms"}
    assert (details["ok"], details["error_code"]) == (code is None, code)
    assert details["duration_ms"] == body["duration_ms"]
    assert client.get("/api/v1/model-runs").json()["total"] == 0


@pytest.mark.parametrize(
    "failure, code",
    [
        (httpx.ReadTimeout, "timeout"),
        (httpx.ConnectTimeout, "connect_timeout"),
        (httpx.ConnectError, "connection_failed"),
        (httpx.ProxyError, "proxy_error"),
    ],
)
def test_model_check_classifies_transport_failures_without_retrying(
    client: TestClient, engine, failure, code: str
):
    seen: list[httpx.Request] = []
    serve = _serve(0, failure)

    def transport(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return serve(request)

    client.app.state.gateway_transport = httpx.MockTransport(transport)
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf, api_key=CHECK_SECRET)
    config = _create_config(client, csrf, provider["id"])

    body = _check_model(client, csrf, config["id"])

    assert (body["ok"], body["error_code"], body["error_detail"]) == (False, code, None)
    assert len(seen) == 1
    assert _audits(engine, "model.config.check")[0][3] == "deny"


@pytest.mark.parametrize(
    "kind, path, answered, exhausted, empty, wire_key",
    [
        (
            "openai_responses",
            "/v1/responses",
            {"status": "completed",
             "output": [{"type": "message", "content": [{"type": "output_text", "text": "OK"}]}]},
            {"status": "incomplete", "incomplete_details": {"reason": "max_output_tokens"}, "output": []},
            {"status": "completed", "output": [{"type": "reasoning", "summary": []}]},
            "max_output_tokens",
        ),
        (
            "anthropic_messages",
            "/v1/messages",
            {"content": [{"type": "text", "text": "OK"}], "stop_reason": "end_turn"},
            {"content": [], "stop_reason": "max_tokens"},
            {"content": [{"type": "thinking", "thinking": "private reasoning"}], "stop_reason": "end_turn"},
            "max_tokens",
        ),
    ],
)
def test_model_check_reads_each_protocol(
    client: TestClient, kind, path, answered, exhausted, empty, wire_key
):
    csrf, _ = _bootstrap(client)
    created = client.post(
        "/api/v1/model-providers",
        json={"name": kind, "kind": kind, "base_url": FAKE_BASE_URL, "api_key": CHECK_SECRET},
        headers={"X-CSRF-Token": csrf},
    )
    assert created.status_code == 201, created.text
    provider = created.json()["provider"]
    config = _create_config(client, csrf, provider["id"])
    seen: list[httpx.Request] = []

    def transport(answer):
        serve = _serve(200, answer)

        def handle(request: httpx.Request) -> httpx.Response:
            seen.append(request)
            return serve(request)

        client.app.state.gateway_transport = httpx.MockTransport(handle)

    transport(answered)
    assert _check_model(client, csrf, config["id"])["ok"] is True
    transport(exhausted)
    body = _check_model(client, csrf, config["id"])
    assert (body["ok"], body["error_code"]) == (False, "limit_exhausted")
    transport(empty)
    body = _check_model(client, csrf, config["id"])
    assert (body["ok"], body["error_code"]) == (False, "empty_response")

    assert [(request.method, request.url.path) for request in seen] == [("POST", path)] * 3
    for request in seen:
        wire = json.loads(request.content)
        assert wire["model"] == MODEL and wire[wire_key] == 128
        assert CHECK_SECRET not in json.dumps(body)
        if kind == "anthropic_messages":
            assert "authorization" not in request.headers
            assert request.headers["x-api-key"] == CHECK_SECRET
        else:
            assert request.headers["authorization"] == f"Bearer {CHECK_SECRET}"
    assert "private reasoning" not in json.dumps(body)


def test_model_check_is_an_admin_action_on_the_saved_configuration(
    client: TestClient, fake: FakeOpenAI
):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])
    url = f"/api/v1/model-configs/{config['id']}/check"
    headers = {"X-CSRF-Token": csrf}

    assert client.post(url).status_code == 403
    # Nothing in the body can override what is checked.
    for body in ({"model_id": "other"}, {"provider_id": str(uuid.uuid4())}, {"max_tokens": 4096}):
        rejected = client.post(url, json=body, headers=headers)
        assert rejected.status_code == 422, rejected.text
    assert fake.requests == []

    # An absent body means the same as an empty one.
    bare = client.post(url, headers=headers)
    assert bare.status_code == 200, bare.text
    assert bare.json()["ok"] is True
    assert len(fake.calls) == 1

    missing = client.post(f"/api/v1/model-configs/{uuid.uuid4()}/check", json={}, headers=headers)
    assert missing.status_code == 404

    created = client.post(
        "/api/v1/participants",
        json={
            "handle": OTHER_HANDLE,
            "display_name": "Other",
            "email": OTHER_EMAIL,
            "password": OTHER_PASSWORD,
        },
        headers=headers,
    )
    assert created.status_code == 201, created.text
    client.cookies.clear()
    other_csrf = _login(client, email=OTHER_EMAIL, password=OTHER_PASSWORD)
    denied = client.post(url, json={}, headers={"X-CSRF-Token": other_csrf})
    assert denied.status_code == 403, denied.text
    assert len(fake.calls) == 1


def test_model_check_sends_nothing_through_a_paused_provider(
    client: TestClient, fake: FakeOpenAI, engine
):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])
    headers = {"X-CSRF-Token": csrf}
    paused = client.patch(
        f"/api/v1/model-providers/{provider['id']}", json={"is_enabled": False}, headers=headers
    )
    assert paused.status_code == 200, paused.text

    response = client.post(f"/api/v1/model-configs/{config['id']}/check", json={}, headers=headers)

    assert response.status_code == 409, response.text
    assert response.json()["reason_code"] == "provider_disabled"
    assert fake.requests == []
    assert _audits(engine, "model.config.check") == []

    assert client.patch(
        f"/api/v1/model-providers/{provider['id']}", json={"is_enabled": True}, headers=headers
    ).status_code == 200
    assert _check_model(client, csrf, config["id"])["ok"] is True


def test_model_check_is_rate_limited_per_model(
    client: TestClient, fake: FakeOpenAI, engine, settings: Settings
):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    first = _create_config(client, csrf, provider["id"], model_id="one")
    second = _create_config(client, csrf, provider["id"], model_id="two")
    headers = {"X-CSRF-Token": csrf}

    for _ in range(settings.gateway_test_rate_limit_max):
        assert _check_model(client, csrf, first["id"])["ok"] is True
    limited = client.post(f"/api/v1/model-configs/{first['id']}/check", json={}, headers=headers)
    assert limited.status_code == 429, limited.text
    assert limited.json()["reason_code"] == "rate_limited"

    # Each model has its own allowance; a refused check sends nothing.
    assert _check_model(client, csrf, second["id"])["ok"] is True
    assert len(fake.calls) == settings.gateway_test_rate_limit_max + 1
    assert len(_audits(engine, "model.config.check")) == settings.gateway_test_rate_limit_max + 1


def test_model_check_respects_the_saved_answer_limit(client: TestClient):
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])
    seen: list[dict] = []

    def transport(request: httpx.Request) -> httpx.Response:
        seen.append(json.loads(request.content))
        return httpx.Response(
            200, json={"choices": [{"message": {"content": "ok"}, "finish_reason": "stop"}]}
        )

    client.app.state.gateway_transport = httpx.MockTransport(transport)
    assert _check_model(client, csrf, config["id"])["ok"] is True
    _saved_cap(client, "model_config", config["id"], 64)
    body = _check_model(client, csrf, config["id"])
    assert body["ok"] is True and body["limits"]["max_output"]["effective"] == 64

    assert [wire["max_tokens"] for wire in seen] == [128, 64]


# --- Provider and model listings (§5-§7) ------------------------------------


def test_provider_auth_methods_and_model_counts_follow_the_kind(client: TestClient):
    """Each provider kind lists its authorization methods; the listing and the
    create/patch answers carry the total and enabled model counts."""
    csrf, _ = _bootstrap(client)
    headers = {"X-CSRF-Token": csrf}
    expected = {
        "openai_compatible": ["none", "api_key"],
        "anthropic_messages": ["api_key"],
        "openai_responses": ["api_key", "account"],
    }
    created: dict[str, dict] = {}
    for kind, methods in expected.items():
        response = client.post(
            "/api/v1/model-providers",
            json={
                "name": kind,
                "base_url": FAKE_BASE_URL,
                "kind": kind,
                **({} if kind == "openai_compatible" else {"api_key": "fixture-secret"}),
            },
            headers=headers,
        )
        assert response.status_code == 201, response.text
        provider = response.json()["provider"]
        assert provider["auth_methods"] == methods
        assert provider["auth_method"] == ("none" if kind == "openai_compatible" else "api_key")
        assert (provider["models_total"], provider["models_enabled"]) == (0, 0)
        created[kind] = provider

    listed = {p["id"]: p for p in client.get("/api/v1/model-providers").json()["providers"]}
    for kind, provider in created.items():
        assert listed[provider["id"]]["auth_methods"] == expected[kind]
        assert (listed[provider["id"]]["models_total"], listed[provider["id"]]["models_enabled"]) == (
            0, 0,
        )

    compatible = created["openai_compatible"]
    first = _create_config(client, csrf, compatible["id"], model_id="one")
    second = _create_config(client, csrf, compatible["id"], model_id="two")
    # A freshly created model is enabled by the column default; one stays off.
    assert (first["is_enabled"], second["is_enabled"]) == (True, True)
    off = client.patch(
        f"/api/v1/model-configs/{second['id']}", json={"is_enabled": False}, headers=headers
    )
    assert off.status_code == 200, off.text

    # PATCH of the provider answers the counts too: one of the two is enabled.
    patched = client.patch(
        f"/api/v1/model-providers/{compatible['id']}",
        json={"name": "Renamed"},
        headers=headers,
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["provider"]["auth_methods"] == ["none", "api_key"]
    assert (patched.json()["provider"]["models_total"], patched.json()["provider"]["models_enabled"]) == (
        2, 1,
    )
    assert patched.json()["provider"]["name"] == "Renamed"

    listed = {p["id"]: p for p in client.get("/api/v1/model-providers").json()["providers"]}
    assert (listed[compatible["id"]]["models_total"], listed[compatible["id"]]["models_enabled"]) == (
        2, 1,
    )
    assert listed[compatible["id"]]["name"] == "Renamed"
    for kind in ("anthropic_messages", "openai_responses"):
        assert listed[created[kind]["id"]]["models_total"] == 0
        assert listed[created[kind]["id"]]["models_enabled"] == 0

    # Enabling the second one moves the enabled counter without touching the total.
    on = client.patch(
        f"/api/v1/model-configs/{second['id']}", json={"is_enabled": True}, headers=headers
    )
    assert on.status_code == 200, on.text
    listed = {p["id"]: p for p in client.get("/api/v1/model-providers").json()["providers"]}
    assert (listed[compatible["id"]]["models_total"], listed[compatible["id"]]["models_enabled"]) == (
        2, 2,
    )


def _legacy_installation(client):
    from app.cli.output_upgrade import inventory
    csrf, _ = _bootstrap(client)
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])
    _saved_cap(client, "model_provider", provider["id"], 1024)
    colleague = _colleague_with_limit(client, csrf, config["id"], 1024, "legacy")
    with client.app.state.sessionmaker() as db:
        plan = inventory(db)
    return colleague, config, plan["fingerprint"], {r["id"] for r in plan["records"]}


def test_output_upgrade_rollback_and_concurrent_replay(client):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier
    from app.cli.output_upgrade import inventory, apply_review
    colleague, config, digest, ids = _legacy_installation(client)
    sessions = client.app.state.sessionmaker
    assert len(ids) == 2
    with sessions() as db:
        assert apply_review(db, digest, ids) == 2
        db.rollback()
        assert inventory(db)["fingerprint"] == digest
    barrier = Barrier(2)

    def update():
        with sessions() as db, db.begin():
            barrier.wait(timeout=10)
            return apply_review(db, digest, ids)

    with ThreadPoolExecutor(2) as pool:
        assert sorted(pool.map(lambda _: update(), range(2))) == [0, 2]
    with sessions() as db:
        assert inventory(db)["records"] == []
        assert inventory(db)["historical_caps"] == 1
        assert apply_review(db, digest, ids) == 0
        assert db.execute(text("select revision_number, max_tokens from colleague_revision "
                               "order by revision_number")).all() == [(1, 1024), (2, None)]
        assert db.scalar(text("select count(*) from audit_event where action='output_limit.upgrade'")) == 2
    assert _wire_limit(client, config, colleague) is None


@pytest.mark.parametrize("operation", ["edit", "disable", "snapshot"])
def test_output_upgrade_concurrent_writer(client, operation):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event
    from app.cli.output_upgrade import apply_review
    colleague, config, digest, ids = _legacy_installation(client)
    sessions = client.app.state.sessionmaker
    started = Event()

    def upgrade():
        with sessions() as other, other.begin():
            started.set()
            return apply_review(other, digest, ids)

    with ThreadPoolExecutor(1) as pool, sessions() as db:
        with db.begin():
            if operation == "edit":
                db.execute(text("update model_provider set max_output_tokens=4096"))
            elif operation == "disable":
                db.execute(text("update colleague set status='disabled'"))
            else:
                db.execute(text("lock table colleague in row exclusive mode"))
                pinned = gateway_service.active_revision(db, uuid.UUID(colleague["id"]))
                assert pinned.max_tokens == 1024
            future = pool.submit(upgrade)
            assert started.wait(10)
        if operation != "snapshot":
            with pytest.raises(ValueError, match="configuration changed"):
                future.result(timeout=20)
            assert db.scalar(text("select count(*) from colleague_revision")) == 1
            if operation == "edit":
                assert db.scalar(text("select max_output_tokens from model_provider")) == 4096
            else:
                assert db.scalar(text("select status from colleague")) == "disabled"
        else:
            assert future.result(timeout=20) == 2
            assert pinned.max_tokens == 1024
            assert gateway_service.active_revision(db, pinned.colleague_id).max_tokens is None


def test_output_concurrent_budget(client):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier
    csrf, _ = _bootstrap(client)
    response = client.put("/api/v1/budget", json={"limit_amount": 1.0, "currency": "USD"},
                          headers={"X-CSRF-Token": csrf})
    assert response.status_code == 200
    both = Barrier(2)

    def reserve():
        with client.app.state.sessionmaker() as db:
            both.wait(timeout=10)
            try:
                gateway_service._reserve_budgets(
                    db, project_id=None, reserve=Decimal("0.75"), currency="USD")
                return "reserved"
            except gateway_service.BudgetError as exc:
                return exc.reason

    with ThreadPoolExecutor(2) as pool:
        assert sorted(pool.map(lambda _: reserve(), range(2))) == ["budget_exceeded", "reserved"]
    assert Decimal(client.get("/api/v1/budget").json()["budget"]["spent_amount"]) == Decimal("0.75")


@pytest.mark.parametrize("kind,field", [
    ("openai_compatible", "max_tokens"),
    ("openai_responses", "max_output_tokens"),
    ("anthropic_messages", "max_tokens"),
])
def test_output_long_wire_and_truncation(client, kind, field):
    csrf, _ = _bootstrap(client)
    headers = {"X-CSRF-Token": csrf}
    provider = client.post("/api/v1/model-providers", json={
        "name": kind, "kind": kind, "base_url": FAKE_BASE_URL, "api_key": CHECK_SECRET,
    }, headers=headers).json()["provider"]
    config = _create_config(client, csrf, provider["id"])
    _patch_config(client, csrf, config["id"], context_window=128000)
    colleague = _create_colleague(client, csrf, config["id"])
    seen = []
    content = "long answer " * 9000

    def serve(request):
        wire = json.loads(request.content)
        seen.append(wire)
        cut = len(seen) == 2
        if kind == "openai_compatible":
            answer = {"choices": [{"message": {"content": content},
                                   "finish_reason": "length" if cut else "stop"}],
                      "usage": {"prompt_tokens": 10, "completion_tokens": 9000}}
        elif kind == "openai_responses":
            answer = {"status": "incomplete" if cut else "completed",
                      "incomplete_details": {"reason": "max_output_tokens"} if cut else None,
                      "output": [{"type": "message", "content": [
                          {"type": "output_text", "text": content}]}]}
        else:
            answer = {"stop_reason": "max_tokens" if cut else "end_turn",
                      "content": [{"type": "text", "text": content}]}
        answer.setdefault("usage", {"input_tokens": 10, "output_tokens": 9000})
        return httpx.Response(200, json=dict(answer, model=MODEL))

    client.app.state.gateway_transport = httpx.MockTransport(serve)
    with client.app.state.engine.begin() as conn:
        conn.execute(text("update model_config set reported_output=32000"))
    first = _complete(client, csrf, colleague["id"])
    assert first.status_code == 200, first.text[:200]
    assert first.json()["content"] == content
    assert first.json()["limits"]["allowed_output"] == seen[0][field] == 32000
    assert first.json()["run"]["completion_tokens"] == 9000
    second = _complete(client, csrf, colleague["id"])
    assert second.status_code == 503
    assert second.json()["reasons"][0]["reason_code"] == "limit_exhausted"
    with client.app.state.engine.begin() as conn:
        conn.execute(text("update model_config set reported_output=null"))
    unknown = _complete(client, csrf, colleague["id"])
    if kind == "anthropic_messages":
        assert unknown.status_code == 422 and len(seen) == 2
        assert unknown.json()["reason_code"] == "limit_data_unavailable"
    else:
        assert unknown.status_code == 200 and len(seen) == 3
        assert field not in seen[-1]
    forbidden = client.post(f"/api/v1/colleagues/{colleague['id']}/complete",
                            json={"messages": [{"role": "user", "content": "hi"}],
                                  "max_tokens": 1024}, headers=headers)
    assert forbidden.status_code == 422
