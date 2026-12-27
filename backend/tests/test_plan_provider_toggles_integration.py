"""Plan-provider toggles and catalog refresh (FIN-01.3, §6.2/§6.5/§5).

The account-bound ``chatgpt_plan`` provider is owned by the project owner.
Unlike an ordinary provider it has no credentials of its own, so only the
display name and the pause switch may change on it, plus the plan models'
enablement and limits; its catalog comes from the codex models endpoint.

Requires a real PostgreSQL (``APPTREK_IT=1``); the provider is a scripted
``httpx.MockTransport`` with a synthetic RSA key: no network is used.
"""

import json
import pathlib
import time
import uuid
from datetime import timedelta
from urllib.parse import parse_qs

import httpx
import jwt
import pytest
from alembic import command
from alembic.config import Config
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select, text
from sqlalchemy.orm import sessionmaker

from app.config import Settings
from app.main import create_app
from app.models.gateway import ChatPlan, ModelConfig, ModelProvider
from app.services import chat_oauth as oauth
from app.services import chat_session, gateway as service, plan_chat
from app.services.auth import utcnow
from app.services.membership import upsert_membership

BACKEND_DIR = pathlib.Path(__file__).resolve().parents[1]

pytestmark = pytest.mark.integration

OWNER_EMAIL = "owner@example.com"
OWNER_PASSWORD = "correct horse battery staple"
OWNER_HANDLE = "owner"


def _reply(spec, request):
    status, body = spec
    return httpx.Response(status, json=body) if body is not None else httpx.Response(status)


class FakeCodex:
    """Scripted Codex device-auth provider: a synthetic key and queued replies."""

    def __init__(self):
        self.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.jwks = [{"kid": "synthetic", **jwt.algorithms.RSAAlgorithm.to_jwk(self.key.public_key(), as_dict=True)}]
        self.polls = ["approve"]
        self.sub = "user-synthetic"
        self.requests = []
        self.grants = []
        # The catalog entries a refresh gets: the bound model already exists,
        # two new ones arrive disabled, and a hidden entry is skipped.
        self.models = [
            {"slug": "gpt-synthetic", "display_name": "Synthetic", "visibility": "list"},
            {"slug": "gpt-listed", "supports_streaming": True, "display_name": "GPT Listed", "visibility": "list",
             "max_context_window": 200000},
            {"slug": "gpt-other", "supports_streaming": True, "display_name": "GPT Other", "visibility": "list"},
            {"slug": "gpt-hidden", "display_name": "GPT Hidden", "visibility": "hide"},
        ]
        self.catalog_status = 200

    def access(self):
        now = int(time.time())
        return jwt.encode(
            {"sub": self.sub, "iss": oauth.ISSUER, "iat": now, "exp": now + 864000,
             "aud": [oauth.RESOURCE], "jti": uuid.uuid4().hex,
             oauth.AUTH_CLAIM: {"chatgpt_account_id": "acct-synthetic",
                                "chatgpt_plan_type": "plus"}},
            self.key, algorithm="RS256", headers={"kid": "synthetic"})

    def sent(self, url):
        return [r for r in self.requests if str(r.url).startswith(url)]

    def __call__(self, request):
        self.requests.append(request)
        assert request.headers["user-agent"] == oauth.USER_AGENT
        url = str(request.url)
        if url == oauth.USERCODE:
            return httpx.Response(200, json={
                "device_auth_id": "device-1", "user_code": "CODE-1", "interval": "1",
                "expires_at": (utcnow() + timedelta(seconds=900)).isoformat()})
        if url == oauth.DEVICE_TOKEN:
            step = self.polls.pop(0) if len(self.polls) > 1 else self.polls[0]
            if step == "approve":
                return httpx.Response(200, json={"authorization_code": "code-synthetic",
                                                 "code_verifier": "verifier-synthetic"})
            return httpx.Response(403)
        if url == oauth.JWKS:
            return httpx.Response(200, json={"keys": self.jwks})
        if url == oauth.TOKEN:
            self.grants.append(parse_qs(request.content.decode()))
            refresh = self.grants[-1]["grant_type"] == ["refresh_token"]
            return httpx.Response(200, json=dict(
                token_type="Bearer", access_token=self.access(),
                refresh_token=("refreshed-" if refresh else "refresh-") + str(len(self.grants)),
                expires_in=3600, scope="openid offline_access"))
        if url == oauth.ISSUER + "/.well-known/openid-configuration":
            return httpx.Response(200, json={"issuer": oauth.ISSUER, "revocation_endpoint": REVOKE})
        if url == REVOKE:
            return httpx.Response(200)
        if url.startswith(plan_chat.CODEX_MODELS):
            assert "client_version=" in url and request.headers["chatgpt-account-id"] == "acct-synthetic"
            if self.catalog_status != 200:
                return httpx.Response(self.catalog_status, json={"error": "synthetic"})
            return httpx.Response(200, json={"models": self.models})
        if url == plan_chat.CODEX_RESPONSES:
            return httpx.Response(200, headers={"content-type": "text/event-stream"}, text=STREAM)
        raise AssertionError(url)


REVOKE = oauth.ISSUER + "/api/accounts/oauth/revoke"
STREAM = (
    'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed",'
    '"output":[{"type":"message","content":[{"type":"output_text","text":"OK"}]}]}}\n\n'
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
                    "TRUNCATE TABLE operation_observation, plan_login, chat_plan, "
                    "model_budget, model_run, colleague_revision, colleague, "
                    "model_config, model_provider, audit_event, api_token, session, "
                    "membership, human_account, ai_profile, participant, project "
                    "RESTART IDENTITY CASCADE"
                )
            )
    finally:
        engine.dispose()
    yield


@pytest.fixture
def codex() -> FakeCodex:
    return FakeCodex()


@pytest.fixture
def settings(postgres_url: str) -> Settings:
    return Settings(
        database_url=postgres_url,
        app_secret_key="unit-test-secret-key-for-device-login",
        session_cookie_secure=False,
        trust_forwarded_for=True,
        argon2_time_cost=2,
        argon2_memory_cost=16384,
        argon2_parallelism=2,
        gateway_egress_proxy="http://proxy.test:8080",
    )


@pytest.fixture
def app(settings: Settings):
    application = create_app(settings)
    application.state.gateway_transport = None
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
def routed(codex: FakeCodex, settings: Settings, monkeypatch):
    """Every provider client reaches the scripted provider through the configured proxy."""
    original = service._http_client

    def build(target, **kwargs):
        assert kwargs["proxy_url"] == settings.gateway_egress_proxy
        if kwargs["transport"] is None:
            kwargs["transport"] = httpx.MockTransport(codex)
        return original(target, **kwargs)

    monkeypatch.setattr(service, "_resolve_addresses", lambda *_: ["8.8.8.8"])
    monkeypatch.setattr(service, "_http_client", build)
    return codex


def _login(client: TestClient, *, email: str, password: str) -> str:
    response = client.post("/api/v1/auth/login", json={"email": email, "password": password})
    assert response.status_code == 200, response.text
    return response.json()["csrf_token"]


def _bootstrap(client: TestClient) -> tuple[str, str]:
    response = client.post(
        "/api/v1/auth/bootstrap",
        json={"handle": OWNER_HANDLE, "display_name": "Owner", "email": OWNER_EMAIL,
              "password": OWNER_PASSWORD},
    )
    assert response.status_code == 201, response.text
    return _login(client, email=OWNER_EMAIL, password=OWNER_PASSWORD), response.json()["participant"]["id"]


def _create_project(client: TestClient, csrf: str, slug: str = "alpha") -> dict:
    response = client.post("/api/v1/projects", json={"slug": slug, "name": slug.title()},
                           headers={"X-CSRF-Token": csrf})
    assert response.status_code == 201, response.text
    return response.json()["project"]


def _create_participant(client: TestClient, csrf: str) -> str:
    response = client.post("/api/v1/participants", json={
        "handle": "other", "display_name": "Other", "email": "other@example.com",
        "password": "another long password"}, headers={"X-CSRF-Token": csrf})
    assert response.status_code == 201, response.text
    return response.json()["participant"]["id"]


def _codex(session_factory, project) -> uuid.UUID:
    """The single @codex colleague identity, member of ``project``."""
    from app.models.ai_profile import AIProfile
    from app.models.participant import Participant

    actor = uuid.uuid4()
    with session_factory() as db:
        db.add(Participant(id=actor, kind="ai", handle="codex", display_name="Codex"))
        db.flush()
        db.add(AIProfile(participant_id=actor, persona="Codex",
                         model_config={"runtime": "external_codex"}))
        upsert_membership(db, participant_id=actor, scope_kind="project", scope_id=project,
                          role="member", now=utcnow())
        db.commit()
    return actor


def _advance(monkeypatch, seconds):
    real = time.time
    monkeypatch.setattr(time, "time", lambda: real() + seconds)


def _plan(session_factory) -> ChatPlan:
    with session_factory() as db:
        return db.scalar(select(ChatPlan))


def _connected_plan(client, csrf, session_factory, codex, monkeypatch, routed):
    """Connect the owner's plan and return the chat path, headers and the plan."""
    pid = uuid.UUID(_create_project(client, csrf)["id"])
    actor = _codex(session_factory, pid)
    path = f"/api/v1/projects/{pid}/chatgpt/"
    headers = {"X-CSRF-Token": csrf}
    monkeypatch.setattr(chat_session, "_post", lambda packet: client.post(
        chat_session.PATH, content=packet, headers={"Host": "api:8000"}))
    started = client.post(path + "start", json={"consent": True}, headers=headers)
    assert started.status_code == 200, started.text
    operation = started.json()
    codex.polls = ["pending", "approve"]
    for _ in ("pending", "approve"):
        reply = client.post(path + "poll", json={"operation_id": operation["operation_id"]},
                            headers=headers)
        assert reply.status_code == 200, reply.text
        _advance(monkeypatch, 2)
    assert reply.json()["state"] == "authorized", reply.text
    listed = client.post(path + "models", params={"operation_id": operation["operation_id"]},
                          headers=headers)
    assert listed.status_code == 200, listed.text
    selected = client.post(path + "select", json={
        "participant_id": str(actor), "model_id": "gpt-synthetic", "consent": True,
        "revision": None, "operation_id": operation["operation_id"]}, headers=headers)
    assert selected.status_code == 200, selected.text
    return path, headers, _plan(session_factory)


# --- 1. Pause switch on the plan provider ----------------------------------


def test_plan_provider_pause_keeps_the_binding_and_allows_name_timeout_and_enabled(
    client, codex, settings, routed, session_factory, monkeypatch
):
    csrf, _ = _bootstrap(client)
    path, headers, plan = _connected_plan(client, csrf, session_factory, codex, monkeypatch, routed)
    with session_factory() as db:
        stored = oauth.unseal(settings, db.get(ChatPlan, plan.provider_id).credentials)
        consent_at = db.get(ChatPlan, plan.provider_id).consent_at
    url = f"/api/v1/model-providers/{plan.provider_id}"

    changed = client.patch(url, json={"timeout_seconds": 5}, headers=headers)
    assert changed.json()["provider"]["timeout_seconds"] == 5
    assert client.patch(url, json={"max_output_tokens": 2048}, headers=headers).status_code == 422
    # Account secrets and endpoint remain pinned.
    for body in (
        {"base_url": "http://127.0.0.1:9999/v1"},
        {"kind": "openai_compatible"},
        {"api_key": "secret"},
        {"allow_unknown_cost": True},
        {"unknown_cost_reserve": 1.0},
    ):
        denied = client.patch(url, json=body, headers=headers)
        assert denied.status_code == 403, denied.text
        assert denied.json()["reason_code"] == "chatgpt_access"

    # A pause switch works and keeps the credentials and consent intact.
    paused = client.patch(url, json={"is_enabled": False}, headers=headers)
    assert paused.status_code == 200, paused.text
    provider = paused.json()["provider"]
    assert provider["is_enabled"] is False
    assert provider["project_id"] == str(plan.project_id)
    with session_factory() as db:
        current = db.get(ModelProvider, plan.provider_id)
        assert current.is_enabled is False
        assert oauth.unseal(settings, db.get(ChatPlan, plan.provider_id).credentials) == stored
        assert db.get(ChatPlan, plan.provider_id).consent_at == consent_at

    # While paused, the model check sends nothing to the provider.
    config_id = client.get("/api/v1/model-configs").json()["configs"][0]["id"]
    check = client.post(f"/api/v1/model-configs/{config_id}/check", json={}, headers=headers)
    assert check.status_code == 409, check.text
    assert check.json()["reason_code"] == "provider_disabled"
    refresh = client.post(f"{url}/refresh-models", headers=headers)
    assert refresh.status_code == 409, refresh.text
    assert refresh.json()["reason_code"] == "provider_disabled"
    # A run would stop before any provider call: the snapshot refuses a paused provider.
    from types import SimpleNamespace
    from app.services import colleague_runtime
    with session_factory() as db:
        revision = plan_chat.latest(db, plan)
        run = SimpleNamespace(snapshot_at=None, params=None)
        _, _, _, error = colleague_runtime._take_snapshot(
            db, run=run, revision=revision, now=utcnow())
        assert error == "config_disabled"
        db.rollback()

    # Turning it back on restores work without a new login.
    resumed = client.patch(url, json={"is_enabled": True}, headers=headers)
    assert resumed.status_code == 200, resumed.text
    assert resumed.json()["provider"]["is_enabled"] is True
    ok = client.post(f"/api/v1/model-configs/{config_id}/check", json={}, headers=headers)
    assert ok.status_code == 200, ok.text
    assert ok.json()["ok"] is True

    # The name may change; another administrator sees the owner's refusal.
    renamed = client.patch(url, json={"name": "My plan"}, headers=headers)
    assert renamed.status_code == 200 and renamed.json()["provider"]["name"] == "My plan"
    other_id = uuid.UUID(_create_participant(client, csrf))
    other = TestClient(client.app)
    other_headers = {"X-CSRF-Token": _login(other, email="other@example.com", password="another long password")}
    with session_factory() as db:
        upsert_membership(db, participant_id=other_id, scope_kind="instance", scope_id=None,
                          role="admin", now=utcnow())
        db.commit()
    denied = other.patch(url, json={"is_enabled": False}, headers=other_headers)
    assert denied.status_code == 403 and denied.json()["reason_code"] == "chatgpt_access"

    with session_factory() as db:
        rows = db.execute(text(
            "select result, details from audit_event where action = 'model.provider.update'"
        )).fetchall()
    assert rows and all(row[0] == "allow" for row in rows)
    assert "secret" not in json.dumps([row[1] for row in rows], default=str)


# --- 2. Plan model enablement and limits -----------------------------------


def test_plan_model_allows_enablement_and_limits_only(
    client, codex, settings, routed, session_factory, monkeypatch
):
    csrf, _ = _bootstrap(client)
    path, headers, plan = _connected_plan(client, csrf, session_factory, codex, monkeypatch, routed)
    with session_factory() as db:
        config = db.scalar(select(ModelConfig).where(ModelConfig.provider_id == plan.provider_id))
    url = f"/api/v1/model-configs/{config.id}"

    for body, status in (
        ({"model_id": "another"}, 422),
        ({"display_name": "Renamed"}, 403),
        ({"cost_input_per_1k": 0.0}, 403),
        ({"cost_output_per_1k": 0.0}, 403),
        ({"currency": "USD"}, 403),
        ({"is_default": True}, 403),
        ({"capabilities": {"streaming": True}}, 403),
    ):
        denied = client.patch(url, json=body, headers=headers)
        assert denied.status_code == status, denied.text
        if status == 403:
            assert denied.json()["reason_code"] == "chatgpt_access"

    # Catalog refresh can lower the runtime ceiling of a saved model.
    with session_factory.begin() as db:
        saved = db.get(ModelConfig, config.id)
        saved.is_enabled = True
        saved.context_window = 872000
        saved.context_window_declared = 872000
        saved.runtime_context = 272000

    enabled = client.patch(url, json={"is_enabled": False}, headers=headers)
    assert enabled.status_code == 200, enabled.text
    assert enabled.json()["config"]["is_enabled"] is False
    payload = enabled.json()["config"]
    assert payload["context_window"] == 872000
    assert payload["limits"]["effective_context"] == 272000
    # Deliberate edits to the context still respect the live ceiling.
    rejected = client.patch(url, json={"context_window": 300000}, headers=headers)
    assert rejected.status_code == 422, rejected.text
    assert rejected.json()["reason_code"] == "context_exceeds_declared"

    limits = client.patch(url, json={
        "context_window": 4096, "context_window_declared": 8192, "max_output_tokens": None,
    }, headers=headers)
    assert limits.status_code == 200, limits.text
    payload = limits.json()["config"]
    assert (payload["context_window"], payload["context_window_declared"],
            payload["max_output_tokens"]) == (4096, 8192, None)
    assert payload["limits"]["effective_context"] == 4096
    assert payload["limits"]["max_output"]["model"] is None

    # The declared maximum still bounds the chosen window.
    exceeds = client.patch(url, json={"context_window": 16384}, headers=headers)
    assert exceeds.status_code == 422, exceeds.text
    assert exceeds.json()["reason_code"] == "context_exceeds_declared"
    cleared = client.patch(url, json={"max_output_tokens": None}, headers=headers)
    assert cleared.status_code == 200 and cleared.json()["config"]["max_output_tokens"] is None

    # The plan's models still cannot be created or deleted by hand.
    created = client.post("/api/v1/model-configs", json={
        "provider_id": str(plan.provider_id), "model_id": "manual", "display_name": "Manual",
    }, headers=headers)
    assert created.status_code == 403 and created.json()["reason_code"] == "chatgpt_access"
    deleted = client.delete(url, headers=headers)
    assert deleted.status_code == 403 and deleted.json()["reason_code"] == "chatgpt_access"

    with session_factory() as db:
        rows = db.execute(text(
            "select result, details from audit_event where action = 'model.config.update'"
        )).fetchall()
    assert len(rows) == 3 and all(row[0] == "allow" for row in rows)


# --- 3. Catalog refresh from the account -----------------------------------


def test_plan_refresh_models_adds_disabled_models_and_is_idempotent(
    client, codex, settings, routed, session_factory, engine, monkeypatch
):
    csrf, _ = _bootstrap(client)
    path, headers, plan = _connected_plan(client, csrf, session_factory, codex, monkeypatch, routed)
    url = f"/api/v1/model-providers/{plan.provider_id}/refresh-models"

    before = {c["model_id"]: c for c in client.get("/api/v1/model-configs").json()["configs"]}
    chosen = before["gpt-synthetic"]
    assert chosen["is_enabled"] is True

    response = client.post(url, headers=headers)
    assert response.status_code == 200, response.text
    body = response.json()
    assert (body["ok"], body["error_code"], body["models_discovered"], body["created"]) == (
        True, None, 3, 2,
    )
    assert "created" in body and "latency_ms" in body

    listed = {c["model_id"]: c for c in client.get("/api/v1/model-configs").json()["configs"]}
    # Existing model keeps its enablement and choice; new ones stay off and unpriced.
    assert listed["gpt-synthetic"]["id"] == chosen["id"]
    assert listed["gpt-synthetic"]["is_enabled"] is True
    assert listed["gpt-synthetic"]["is_default"] is False
    assert "gpt-hidden" not in listed
    for slug in ("gpt-listed", "gpt-other"):
        assert (listed[slug]["is_enabled"], listed[slug]["is_default"]) == (False, False)
        assert (listed[slug]["cost_input_per_1k"], listed[slug]["cost_output_per_1k"]) == (None, None)
        assert listed[slug]["capabilities"] == {"streaming": True}
    assert listed["gpt-listed"]["display_name"] == "GPT Listed"
    assert listed["gpt-listed"]["context_window_declared"] == 200000
    assert listed["gpt-other"]["display_name"] == "GPT Other"
    assert listed["gpt-other"]["context_window_declared"] is None
    # The chosen model is still bound to the colleague revision.
    assert client.post(path + "status", headers=headers).json()["model"] == "gpt-synthetic"

    # A second refresh creates nothing; the catalog is already up to date.
    second = client.post(url, headers=headers).json()
    assert (second["ok"], second["created"], second["models_discovered"]) == (True, 0, 3)
    with engine.begin() as connection:
        assert connection.execute(
            text("select count(*) from model_config where provider_id = :pid"),
            {"pid": str(plan.provider_id)},
        ).scalar_one() == 3

    with engine.begin() as connection:
        audits = connection.execute(text(
            "select result, details from audit_event where action = 'model.provider.refresh_models'"
        )).fetchall()
    assert [row[0] for row in audits] == ["allow", "allow"]
    assert [row[1]["created"] for row in audits] == [2, 0]
    assert [row[1]["models_discovered"] for row in audits] == [3, 3]
    assert "error_code" in audits[0][1] and audits[0][1]["ok"] is True

    # The existing catalog entry picks up a changed declared context on the next refresh.
    codex.models[1]["max_context_window"] = 400000
    third = client.post(url, headers=headers).json()
    assert (third["ok"], third["created"]) == (True, 0)
    listed = {c["model_id"]: c for c in client.get("/api/v1/model-configs").json()["configs"]}
    assert listed["gpt-listed"]["context_window_declared"] == 400000
    assert listed["gpt-listed"]["is_enabled"] is False


def test_plan_refresh_models_without_a_binding_reports_not_connected(
    client, codex, settings, routed, session_factory, monkeypatch
):
    csrf, _ = _bootstrap(client)
    path, headers, plan = _connected_plan(client, csrf, session_factory, codex, monkeypatch, routed)
    assert client.post(path + "disconnect", headers=headers).json()["connected"] is False

    calls = len(codex.requests)
    response = client.post(
        f"/api/v1/model-providers/{plan.provider_id}/refresh-models", headers=headers
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert (body["ok"], body["error_code"], body["models_discovered"], body["created"]) == (
        False, "chatgpt_not_connected", None, 0,
    )
    assert len(codex.requests) == calls  # nothing was asked of the provider


def test_plan_refresh_models_provider_error_is_reported(
    client, codex, settings, routed, session_factory, monkeypatch
):
    csrf, _ = _bootstrap(client)
    path, headers, plan = _connected_plan(client, csrf, session_factory, codex, monkeypatch, routed)
    codex.catalog_status = 500
    response = client.post(
        f"/api/v1/model-providers/{plan.provider_id}/refresh-models", headers=headers
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert (body["ok"], body["error_code"], body["created"]) == (False, "http_500", 0)


def test_plan_refresh_models_refuses_a_non_owner_admin(
    client, codex, settings, routed, session_factory, monkeypatch
):
    csrf, _ = _bootstrap(client)
    path, headers, plan = _connected_plan(client, csrf, session_factory, codex, monkeypatch, routed)
    other_id = uuid.UUID(_create_participant(client, csrf))
    other = TestClient(client.app)
    other_headers = {"X-CSRF-Token": _login(other, email="other@example.com", password="another long password")}
    with session_factory() as db:
        upsert_membership(db, participant_id=other_id, scope_kind="instance", scope_id=None,
                          role="admin", now=utcnow())
        db.commit()
    calls = len(codex.requests)
    for action, payload in (("status", {}), ("start", {"consent": True}), ("disconnect", {})):
        refused = other.post(f"/api/v1/model-accounts/{plan.provider_id}/{action}",
                             json=payload, headers=other_headers)
        assert refused.status_code == 403
    assert other.post(f"/api/v1/model-providers/{plan.provider_id}/test",
                      headers=other_headers).status_code == 403
    denied = other.post(
        f"/api/v1/model-providers/{plan.provider_id}/refresh-models", headers=other_headers
    )
    assert denied.status_code == 403 and denied.json()["reason_code"] == "chatgpt_access"
    assert len(codex.requests) == calls
