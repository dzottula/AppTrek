"""Integration tests for the device-code login to a personal ChatGPT plan.

Requires a real PostgreSQL (``APPTREK_IT=1``). The provider is a scripted
``httpx.MockTransport`` with a synthetic RSA key: no network is used, nothing
leaves the test process and no real account is involved.
"""

import json
import pathlib
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from urllib.parse import parse_qs

import httpx
import jwt
import pytest
from app.models.gateway import ModelConfig
from alembic import command
from alembic.config import Config
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select, text
from sqlalchemy.orm import sessionmaker

from app.config import Settings
from app.core.errors import DomainError
from app.main import create_app
from app.models.diagnostics import PlanLogin
from app.models.gateway import ChatPlan, ModelConfig
from app.services import chat_oauth as oauth
from app.services import chat_session, gateway as service, plan_chat
from app.services.chat_oauth import PROFILE_CLAIM
from app.services.auth import utcnow
from app.services.membership import upsert_membership

BACKEND_DIR = pathlib.Path(__file__).resolve().parents[1]

pytestmark = pytest.mark.integration

OWNER_EMAIL = "owner@example.com"
OWNER_PASSWORD = "correct horse battery staple"
OWNER_HANDLE = "owner"
OTHER_EMAIL = "other@example.com"
OTHER_PASSWORD = "another long password"
OTHER_HANDLE = "other"

REVOKE = oauth.ISSUER + "/api/accounts/oauth/revoke"
_REAL_TIME = time.time
POLL_REPLIES = {
    "pending": (403, None),
    "slow_down": (429, None),
    "error": (500, None),
    "denied": (400, {"error": "access_denied"}),
    "expired": (400, {"error": "expired_token"}),
}
STREAM = (
    'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed",'
    '"output":[{"type":"message","content":[{"type":"output_text","text":"OK"}]}]}}\n\n'
)


def _reply(spec, request):
    status, body = spec
    return httpx.Response(status, json=body) if body is not None else httpx.Response(status)


class FakeCodex:
    """Scripted Codex device-auth provider: a synthetic key and queued replies."""

    def __init__(self):
        self.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.jwks = [{"kid": "synthetic", **jwt.algorithms.RSAAlgorithm.to_jwk(self.key.public_key(), as_dict=True)}]
        self.codes = [(200, None)]
        self.polls = ["approve"]
        self.tokens = []
        self.revoke_reply = (200, None)
        self.models = [
            {"slug": "gpt-synthetic", "display_name": "Synthetic", "visibility": "list"},
            {"slug": "hidden", "display_name": "Hidden", "visibility": "hide"},
            {"slug": "gpt-mini", "visibility": "list"},
        ]
        self.sub = "user-synthetic"
        self.email = "owner@example.invalid"
        # When set, the grant also carries an id_token with this e-mail claim.
        self.identity = None
        self.latency = 0.0
        self.requests = []
        self.grants = []
        self.revoked = []
        self.chats = []
        # When set, each chat request consumes one ``(status, headers, text)`` reply
        # or raises the given exception class instead of the default stream.
        self.chat_replies = []

    def access(self):
        # ``jti`` makes every issued token unique: a refresh in the same second
        # must still produce a different access token than the one it replaces.
        now = int(_REAL_TIME())
        return jwt.encode(
            {"sub": self.sub, "iss": oauth.ISSUER, "iat": now, "exp": now + 864000, "aud": [oauth.RESOURCE],
             "jti": uuid.uuid4().hex, PROFILE_CLAIM: {"email": self.email},
             oauth.AUTH_CLAIM: {"chatgpt_account_id": "acct-synthetic", "chatgpt_plan_type": "plus",
                                 "chatgpt_data_residency": "eu"}},
            self.key, algorithm="RS256", headers={"kid": "synthetic"})

    def sent(self, url):
        return [r for r in self.requests if str(r.url).startswith(url)]

    def __call__(self, request):
        self.requests.append(request)
        assert request.headers["user-agent"] == oauth.USER_AGENT
        url = str(request.url)
        if url == oauth.USERCODE:
            count = len(self.sent(oauth.USERCODE))
            if self.codes[0] != (200, None):
                return _reply(self.codes[min(count - 1, len(self.codes) - 1)], request)
            return httpx.Response(200, json={
                "device_auth_id": f"device-{count}", "user_code": f"CODE-{count}", "interval": "1",
                "expires_at": (utcnow() + timedelta(seconds=900)).isoformat()})
        if url == oauth.DEVICE_TOKEN:
            time.sleep(self.latency)
            step = self.polls.pop(0) if len(self.polls) > 1 else self.polls[0]
            if step == "network":
                raise httpx.ConnectError("synthetic", request=request)
            if step == "approve":
                return httpx.Response(200, json={"authorization_code": "code-synthetic", "code_verifier": "verifier-synthetic"})
            return _reply(POLL_REPLIES[step], request)
        if url == oauth.JWKS:
            return httpx.Response(200, json={"keys": self.jwks})
        if url == oauth.TOKEN:
            if self.tokens:
                return _reply(self.tokens[min(len(self.grants), len(self.tokens) - 1)], request)
            self.grants.append(parse_qs(request.content.decode()))
            refresh = self.grants[-1]["grant_type"] == ["refresh_token"]
            grant = dict(
                token_type="Bearer", access_token=self.access(),
                refresh_token=("refreshed-" if refresh else "refresh-") + str(len(self.grants)),
                expires_in=3600, scope="openid offline_access")
            if self.identity:
                now = int(_REAL_TIME())
                grant["id_token"] = jwt.encode(
                    {"sub": self.sub, "iss": oauth.ISSUER, "aud": oauth.CLIENT_ID, "iat": now, "exp": now + 600,
                     "jti": uuid.uuid4().hex, "email": self.identity},
                    self.key, algorithm="RS256", headers={"kid": "synthetic"})
            return httpx.Response(200, json=grant)
        if url == oauth.ISSUER + "/.well-known/openid-configuration":
            return httpx.Response(200, json={"issuer": oauth.ISSUER, "revocation_endpoint": REVOKE})
        if url == REVOKE:
            self.revoked.append(parse_qs(request.content.decode()))
            return _reply(self.revoke_reply, request)
        if url.startswith(plan_chat.CODEX_MODELS):
            assert "client_version=" in url and request.headers["chatgpt-account-id"] == "acct-synthetic"
            return httpx.Response(200, json={"models": self.models})
        if url == plan_chat.CODEX_RESPONSES:
            self.chats.append(json.loads(request.content))
            if self.chat_replies:
                reply = self.chat_replies.pop(0)
                if isinstance(reply, type):
                    raise reply("synthetic", request=request)
                status, headers, stream = reply
                return httpx.Response(status, headers=headers, text=stream)
            return httpx.Response(200, headers={"content-type": "text/event-stream"}, text=STREAM)
        raise AssertionError(url)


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
def csrf_and_owner(client):
    return _bootstrap(client)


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
    hosts = []

    def build(target, **kwargs):
        assert kwargs["proxy_url"] == settings.gateway_egress_proxy
        hosts.append(target.host)
        if kwargs["transport"] is None:
            kwargs["transport"] = httpx.MockTransport(codex)
        return original(target, **kwargs)

    monkeypatch.setattr(service, "_resolve_addresses", lambda *_: ["8.8.8.8"])
    monkeypatch.setattr(service, "_http_client", build)
    return hosts


def _login(client: TestClient, *, email: str, password: str) -> str:
    response = client.post("/api/v1/auth/login", json={"email": email, "password": password})
    assert response.status_code == 200, response.text
    return response.json()["csrf_token"]


def _bootstrap(client: TestClient) -> tuple[str, str]:
    response = client.post(
        "/api/v1/auth/bootstrap",
        json={"handle": OWNER_HANDLE, "display_name": "Owner", "email": OWNER_EMAIL, "password": OWNER_PASSWORD},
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
        "handle": OTHER_HANDLE, "display_name": "Other", "email": OTHER_EMAIL, "password": OTHER_PASSWORD},
        headers={"X-CSRF-Token": csrf})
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
        db.add(AIProfile(participant_id=actor, persona="Codex", model_config={"runtime": "external_codex"}))
        upsert_membership(db, participant_id=actor, scope_kind="project", scope_id=project, role="member", now=utcnow())
        db.commit()
    return actor


def _member(session_factory, participant, project, role="member"):
    with session_factory() as db:
        upsert_membership(db, participant_id=participant, scope_kind="project", scope_id=project, role=role, now=utcnow())
        db.commit()


def _advance(monkeypatch, seconds):
    real = time.time
    monkeypatch.setattr(time, "time", lambda: real() + seconds)


def _start(client, path, headers) -> dict:
    response = client.post(path + "start", json={"consent": True}, headers=headers)
    assert response.status_code == 200, response.text
    return response.json()


def _poll(client, path, headers, operation_id):
    return client.post(path + "poll", json={"operation_id": operation_id}, headers=headers)


def _authorize(client, codex, path, headers, monkeypatch, polls=("pending", "approve")) -> dict:
    """Run ``start`` and the polls up to the authorized state."""
    operation = _start(client, path, headers)
    codex.polls = list(polls)
    for _ in polls:
        reply = _poll(client, path, headers, operation["operation_id"])
        assert reply.status_code == 200, reply.text
        _advance(monkeypatch, 2)
    assert reply.json()["state"] == "authorized", reply.text
    return operation


def _select(client, path, headers, operation, actor, *, model="gpt-synthetic", revision=None):
    return client.post(path + "select", json={
        "participant_id": str(actor), "model_id": model, "consent": True,
        "revision": revision, "operation_id": operation["operation_id"]}, headers=headers)


def _plan(session_factory) -> ChatPlan:
    with session_factory() as db:
        return db.scalar(select(ChatPlan))


def test_device_login_authorizes_selects_and_keeps_tokens_server_side(
    client, csrf_and_owner, session_factory, settings, codex, routed, monkeypatch
):
    csrf, owner = csrf_and_owner
    pid = uuid.UUID(_create_project(client, csrf)["id"])
    actor = _codex(session_factory, pid)
    path = f"/api/v1/projects/{pid}/chatgpt/"
    headers = {"X-CSRF-Token": csrf}
    monkeypatch.setattr(chat_session, "_post", lambda packet: client.post(
        chat_session.PATH, content=packet, headers={"Host": "api:8000"}))

    status = client.post(path + "status", headers=headers)
    assert status.status_code == 200, status.text
    assert status.json() == {"provider_id": None, "enabled": True, "connected": False, "model": None,
                             "participant_id": str(actor), "revision": None, "reason": None,
                             "account_email": None, "plan_type": None}

    started = client.post(path + "start", json={"consent": True}, headers=headers)
    assert started.status_code == 200, started.text
    operation = started.json()
    assert set(operation) == {"operation_id", "user_code", "verification_url", "interval", "expires_in"}
    assert operation["user_code"] == "CODE-1"
    assert operation["verification_url"] == "https://auth.openai.com/codex/device"
    assert operation["interval"] == 1 and 0 < operation["expires_in"] <= 900
    assert started.headers["cache-control"] == "no-store"
    assert started.headers["x-operation-id"] == operation["operation_id"]
    assert client.post(path + "start", json={"consent": True}, headers=headers).json() == operation
    assert client.post(path + "start", json={"consent": False}, headers=headers).status_code == 422
    assert len(codex.sent(oauth.USERCODE)) == 1

    codex.polls = ["pending", "approve"]
    waiting = _poll(client, path, headers, operation["operation_id"])
    assert waiting.status_code == 200, waiting.text
    assert waiting.json()["state"] == "pending" and waiting.json()["user_code"] == "CODE-1"
    assert abs(waiting.json()["remaining_s"] - operation["expires_in"]) <= 1 and waiting.json()["interval"] == 1
    early = _poll(client, path, headers, operation["operation_id"]).json()
    assert early["state"] == "pending" and len(codex.sent(oauth.DEVICE_TOKEN)) == 1
    _advance(monkeypatch, 2)
    approved = _poll(client, path, headers, operation["operation_id"])
    assert approved.status_code == 200, approved.text
    assert approved.json() == {"state": "authorized", "remaining_s": approved.json()["remaining_s"], "interval": 0}
    assert 595 <= approved.json()["remaining_s"] <= 600
    assert len(codex.sent(oauth.TOKEN)) == 1 and len(codex.sent(oauth.JWKS)) == 1
    with session_factory() as db:
        stored = oauth.unseal(settings, db.get(PlanLogin, pid).credentials)
    assert stored["sub"] == codex.sub and stored["account_id"] == "acct-synthetic"
    assert stored["client_id"] == oauth.CLIENT_ID and stored["refresh_token"] == "refresh-1"
    assert _poll(client, path, headers, operation["operation_id"]).json()["state"] == "authorized"
    assert len(codex.sent(oauth.TOKEN)) == 1 and len(codex.sent(oauth.DEVICE_TOKEN)) == 2
    assert codex.sent(oauth.TOKEN)[0].headers["content-type"].startswith("application/x-www-form-urlencoded")
    assert parse_qs(codex.sent(oauth.TOKEN)[0].content.decode()) == {
        "grant_type": ["authorization_code"], "code": ["code-synthetic"], "code_verifier": ["verifier-synthetic"],
        "redirect_uri": [oauth.REDIRECT_URI], "client_id": [oauth.CLIENT_ID]}

    listed = client.post(path + "models", params={"operation_id": operation["operation_id"]}, headers=headers)
    assert listed.status_code == 200, listed.text
    assert listed.json() == {"models": ["gpt-synthetic", "gpt-mini"],
                             "names": {"gpt-synthetic": "Synthetic", "gpt-mini": "gpt-mini"}}

    missing = _select(client, path, headers, operation, actor, model="not-listed")
    assert missing.status_code == 409 and missing.json()["reason_code"] == "chatgpt_model_unavailable"
    calls = len(codex.requests)
    selected = _select(client, path, headers, operation, actor)
    assert selected.status_code == 200, selected.text
    assert selected.json() == {"connected": True, "model": "gpt-synthetic"}
    assert len(codex.requests) == calls and not codex.chats
    assert _select(client, path, headers, operation, actor).status_code == 409
    current = client.post(path + "status", headers=headers).json()
    assert current == {"provider_id": current["provider_id"], "enabled": True, "connected": True,
                       "model": "gpt-synthetic", "participant_id": str(actor), "revision": current["revision"],
                       "reason": None, "account_email": "owner@example.invalid", "plan_type": "plus"}
    plan = _plan(session_factory)
    assert current["provider_id"] == str(plan.provider_id) and current["revision"]
    with session_factory() as db:
        login = db.get(PlanLogin, pid)
        assert login.credentials is None and login.pending is None
    assert plan.owner_id == uuid.UUID(owner) and plan.consent_at and plan.host_id == login.host_id
    assert stored["access_token"] not in plan.credentials and stored["refresh_token"] not in plan.credentials
    assert oauth.unseal(settings, plan.credentials) == stored
    assert chat_session.lookup(settings, plan, "check") is True
    assert chat_session.lookup(settings, plan, "access") == stored["access_token"]

    history = client.get("/api/v1/logs", params={"tab": "auth", "project": pid, "operation": operation["operation_id"]})
    assert history.status_code == 200, history.text
    assert {item["stage"] for item in history.json()["items"]} == {"start", "poll", "models", "select"}
    for response in (started, waiting, approved, listed, selected, status, history):
        assert stored["access_token"] not in response.text and stored["refresh_token"] not in response.text
        assert "device_auth_id" not in response.text and "code_verifier" not in response.text
    for tab in ("audit", "auth", "models", "system", "events"):
        report = client.post("/api/v1/logs/export", json={"tab": tab}, headers=headers)
        assert report.status_code == 200, report.text
        assert stored["access_token"] not in report.text and stored["refresh_token"] not in report.text
    assert sorted(set(routed)) == ["auth.openai.com", "chatgpt.com"]


def test_status_shows_the_connected_account_and_forgets_it_on_disconnect(
    client, csrf_and_owner, session_factory, settings, codex, routed, monkeypatch
):
    """§5: the binding shows the account (e-mail, plan); tokens never leave and
    the address is not written to observations or audit records."""
    csrf, _ = csrf_and_owner
    pid = uuid.UUID(_create_project(client, csrf)["id"])
    actor = _codex(session_factory, pid)
    path = f"/api/v1/projects/{pid}/chatgpt/"
    headers = {"X-CSRF-Token": csrf}
    monkeypatch.setattr(chat_session, "_post", lambda packet: client.post(
        chat_session.PATH, content=packet, headers={"Host": "api:8000"}))

    # The address in the id_token wins over the one carried by the access token.
    codex.identity = "id-owner@example.invalid"
    operation = _authorize(client, codex, path, headers, monkeypatch)
    with session_factory() as db:
        staged = oauth.unseal(settings, db.get(PlanLogin, pid).credentials)
    assert staged["email"] == "id-owner@example.invalid" and staged["plan_type"] == "plus"
    assert _select(client, path, headers, operation, actor).status_code == 200
    stored = oauth.unseal(settings, _plan(session_factory).credentials)

    status = client.post(path + "status", headers=headers)
    assert status.status_code == 200 and status.headers["cache-control"] == "no-store", status.text
    assert status.json() == {"provider_id": str(_plan(session_factory).provider_id), "enabled": True,
                             "connected": True, "model": "gpt-synthetic", "participant_id": str(actor),
                             "revision": status.json()["revision"], "reason": None,
                             "account_email": "id-owner@example.invalid", "plan_type": "plus"}
    assert "access_token" not in status.text and "refresh_token" not in status.text
    assert stored["access_token"] not in status.text and stored["refresh_token"] not in status.text

    # A token refresh without an id_token keeps the account already known.
    codex.identity, codex.email = None, None
    with session_factory() as db:
        db.scalar(select(ChatPlan)).credentials = oauth.seal(settings, {**stored, "expires": 0})
        db.commit()
    assert chat_session.lookup(settings, _plan(session_factory), "access") == oauth.unseal(
        settings, _plan(session_factory).credentials)["access_token"]
    renewed = oauth.unseal(settings, _plan(session_factory).credentials)
    assert renewed["id_token"] == stored["id_token"] and renewed["refresh_token"] == "refreshed-2"
    assert renewed["access_token"] != stored["access_token"]
    assert (renewed["email"], renewed["plan_type"]) == ("id-owner@example.invalid", "plus")
    current = client.post(path + "status", headers=headers).json()
    assert (current["connected"], current["account_email"], current["plan_type"]) == (
        True, "id-owner@example.invalid", "plus")

    history = client.get("/api/v1/logs", params={"tab": "auth", "project": pid}, headers=headers)
    assert history.status_code == 200, history.text
    assert {item["stage"] for item in history.json()["items"]} >= {"start", "poll", "select"}
    for tab in ("audit", "auth", "models", "system", "events"):
        report = client.post("/api/v1/logs/export", json={"tab": tab}, headers=headers)
        assert report.status_code == 200, report.text
        assert "example.invalid" not in report.text
        assert renewed["access_token"] not in report.text and renewed["refresh_token"] not in report.text
    assert "example.invalid" not in history.text
    assert renewed["access_token"] not in history.text

    assert client.post(path + "disconnect", headers=headers).json() == {"connected": False}
    status = client.post(path + "status", headers=headers).json()
    assert (status["connected"], status["account_email"], status["plan_type"]) == (False, None, None)
    assert oauth.unseal(settings, _plan(session_factory).credentials) == {
        "client_id": oauth.CLIENT_ID, "sub": codex.sub, "account_id": "acct-synthetic"}


def _connected_plan(client, csrf, session_factory, codex, monkeypatch):
    """Connect the owner's plan and return the chat path, headers and the plan."""
    pid = uuid.UUID(_create_project(client, csrf)["id"])
    actor = _codex(session_factory, pid)
    path = f"/api/v1/projects/{pid}/chatgpt/"
    headers = {"X-CSRF-Token": csrf}
    monkeypatch.setattr(chat_session, "_post", lambda packet: client.post(
        chat_session.PATH, content=packet, headers={"Host": "api:8000"}))
    operation = _authorize(client, codex, path, headers, monkeypatch)
    assert _select(client, path, headers, operation, actor).status_code == 200
    return path, headers, _plan(session_factory)


def test_model_check_of_a_plan_model_goes_through_the_owner_binding(
    client, csrf_and_owner, session_factory, settings, codex, routed, monkeypatch
):
    csrf, owner = csrf_and_owner
    settings.gateway_test_rate_limit_max = 12
    path, headers, plan = _connected_plan(client, csrf, session_factory, codex, monkeypatch)
    with session_factory() as db:
        config_id = db.scalar(select(ModelConfig.id).where(ModelConfig.provider_id == plan.provider_id))
    url = f"/api/v1/model-configs/{config_id}/check"
    listed = client.get("/api/v1/model-configs").json()["configs"]
    assert [(c["id"], c["model_id"], c["provider_id"]) for c in listed] == [
        (str(config_id), "gpt-synthetic", str(plan.provider_id))]
    assert listed[0]["limits"]["max_output"] == {
        "model": None, "provider": None, "colleague": None, "effective": None}

    def check() -> dict:
        response = client.post(url, json={}, headers=headers)
        assert response.status_code == 200, response.text
        return response.json()

    calls = len(codex.requests)
    body = check()
    assert (body["ok"], body["error_code"], body["config_id"], body["model_id"]) == (
        True, None, str(config_id), "gpt-synthetic")
    assert len(codex.sent(plan_chat.CODEX_RESPONSES)) == 1 and len(codex.requests) == calls + 1
    wire = codex.chats[-1]
    assert wire["model"] == "gpt-synthetic"
    assert wire["input"] == [{"role": "user", "content": "Reply OK"}]
    assert wire["store"] is False and wire["stream"] is True and "max_output_tokens" not in wire
    stored = oauth.unseal(settings, _plan(session_factory).credentials)
    assert "OK" not in json.dumps(body)
    for secret in (stored["access_token"], stored["refresh_token"]):
        assert secret not in json.dumps(body)

    sse = {"content-type": "text/event-stream"}
    empty = ('event: response.completed\ndata: {"type":"response.completed","response":'
             '{"status":"completed","output":[]}}\n\n')
    for reply, code in (
        ((401, {}, "denied"), "access_denied"),
        ((429, {}, "subscription_sharing_usage_limit_exceeded"), "quota_exceeded"),
        ((429, {}, "slow down"), "rate_limited"),
        ((200, {}, "<html>not a stream</html>"), "incompatible_format"),
        ((200, sse, empty), "empty_response"),
        (httpx.ReadTimeout, "timeout"),
    ):
        codex.chat_replies.append(reply)
        body = check()
        assert (body["ok"], body["error_code"], body["error_detail"]) == (False, code, None)
    assert len(codex.sent(plan_chat.CODEX_RESPONSES)) == 7

    # The plan model belongs to its owner only: another administrator sends nothing.
    other_id = uuid.UUID(_create_participant(client, csrf))
    other = TestClient(client.app)
    other_headers = {"X-CSRF-Token": _login(other, email=OTHER_EMAIL, password=OTHER_PASSWORD)}
    with session_factory() as db:
        upsert_membership(db, participant_id=other_id, scope_kind="instance", scope_id=None,
                          role="admin", now=utcnow())
        db.commit()
    calls = len(codex.requests)
    denied = other.post(url, json={}, headers=other_headers)
    assert denied.status_code == 403 and denied.json()["reason_code"] == "chatgpt_access"
    assert other.get("/api/v1/model-configs").json()["configs"] == []
    assert len(codex.requests) == calls

    # Without an access token there is nothing to ask the provider: no request at all.
    assert client.post(path + "disconnect", headers=headers).json()["connected"] is False
    calls = len(codex.requests)
    body = check()
    assert (body["ok"], body["error_code"]) == (False, "chatgpt_not_connected")
    assert len(codex.requests) == calls

    with session_factory() as db:
        rows = db.execute(text(
            "select actor_participant_id, target_type, target_id, details "
            "from audit_event where action = 'model.config.check'")).fetchall()
    assert len(rows) == 8
    assert {str(row[0]) for row in rows} == {owner}
    assert {(row[1], row[2]) for row in rows} == {("model_config", str(config_id))}
    assert [row[3]["error_code"] for row in rows] == [None, "access_denied", "quota_exceeded",
        "rate_limited", "incompatible_format", "empty_response", "timeout", "chatgpt_not_connected"]
    for row in rows:
        assert set(row[3]) == {"ok", "error_code", "duration_ms"}
    audits = json.dumps([row[3] for row in rows], default=str)
    assert "OK" not in audits
    for secret in (stored["access_token"], stored["refresh_token"]):
        assert secret not in audits


def test_login_requires_csrf_session_admin_and_project_ownership(
    client, csrf_and_owner, session_factory, settings, codex, routed, monkeypatch
):
    csrf, _ = csrf_and_owner
    pid = uuid.UUID(_create_project(client, csrf)["id"])
    actor = _codex(session_factory, pid)
    path = f"/api/v1/projects/{pid}/chatgpt/"
    headers = {"X-CSRF-Token": csrf}
    operation = _authorize(client, codex, path, headers, monkeypatch)
    operation_id = operation["operation_id"]
    bodies = {"start": {"consent": True}, "poll": {"operation_id": operation_id}, "cancel": {"operation_id": operation_id},
              "select": {"participant_id": str(actor), "model_id": "gpt-synthetic", "consent": True,
                         "revision": None, "operation_id": operation_id}}
    stages = ("start", "poll", "models", "select", "cancel", "disconnect", "status")
    for stage in stages:
        assert client.post(path + stage, json=bodies.get(stage)).status_code == 403
    token = client.post("/api/v1/tokens", json={"name": "script"}, headers=headers).json()["token"]
    for stage in stages:
        denied = client.post(path + stage, json=bodies.get(stage), headers={"Authorization": "Bearer " + token})
        assert denied.status_code == 403 and denied.json()["reason_code"] == "chatgpt_access"

    other_id = uuid.UUID(_create_participant(client, csrf))
    other = TestClient(client.app)
    other_headers = {"X-CSRF-Token": _login(other, email=OTHER_EMAIL, password=OTHER_PASSWORD)}
    for stage in ("start", "poll", "status"):
        assert other.post(path + stage, json=bodies.get(stage), headers=other_headers).status_code == 403
    with session_factory() as db:
        upsert_membership(db, participant_id=other_id, scope_kind="instance", scope_id=None, role="admin", now=utcnow())
        db.commit()
    _member(session_factory, other_id, pid, "admin")
    for stage in ("start", "poll", "status"):
        denied = other.post(path + stage, json=bodies.get(stage), headers=other_headers)
        assert denied.status_code == 403 and denied.json()["reason_code"] == "chatgpt_access"
    own = uuid.UUID(_create_project(other, other_headers["X-CSRF-Token"], slug="other")["id"])
    _member(session_factory, actor, own)
    own_path = f"/api/v1/projects/{own}/chatgpt/"
    assert _start(other, own_path, other_headers)["user_code"] == "CODE-2"
    foreign = other.post(own_path + "poll", json={"operation_id": operation_id}, headers=other_headers)
    assert foreign.status_code == 409 and foreign.json()["reason_code"] == "chatgpt_state"

    second = TestClient(client.app)
    second_headers = {"X-CSRF-Token": _login(second, email=OWNER_EMAIL, password=OWNER_PASSWORD)}
    for client_, session_headers, used in ((second, second_headers, operation_id),
                                           (client, headers, uuid.uuid4())):
        reply = client_.post(path + "poll", json={"operation_id": str(used)}, headers=session_headers)
        assert reply.status_code == 409 and reply.json()["reason_code"] == "chatgpt_state"
    assert client.post("/api/v1/auth/logout", headers=headers).status_code == 200
    assert client.get("/api/v1/auth/me").status_code == 401
    assert _poll(client, path, headers, operation_id).status_code == 401


@pytest.mark.parametrize(("steps", "state", "error", "exchanges"), [
    (["pending", "denied"], "denied", "chatgpt_denied", 0),
    (["pending", "expired"], "expired", "chatgpt_expired", 0),
    (["network", "error"] * 3, "failed", "chatgpt_provider_error", 0),
    (["approve"], "failed", "chatgpt_auth", 1),
])
def test_login_ends_in_a_terminal_state_without_authorizing(
    client, csrf_and_owner, session_factory, codex, routed, monkeypatch, steps, state, error, exchanges
):
    csrf, _ = csrf_and_owner
    pid = uuid.UUID(_create_project(client, csrf)["id"])
    actor = _codex(session_factory, pid)
    path = f"/api/v1/projects/{pid}/chatgpt/"
    headers = {"X-CSRF-Token": csrf}
    operation = _start(client, path, headers)
    operation_id = operation["operation_id"]
    codex.polls = list(steps)
    if exchanges:
        codex.tokens = [(400, {"error": "invalid_grant"})]
    for step in steps[:-1]:
        reply = _poll(client, path, headers, operation_id)
        assert reply.json()["state"] == "pending" and "error" not in reply.json(), reply.text
        _advance(monkeypatch, 2)
    last = _poll(client, path, headers, operation_id)
    assert last.status_code == 200 and last.json() == {"state": state, "remaining_s": 0, "interval": 0, "error": error}
    assert last.headers["x-operation-id"] == operation_id
    assert len(codex.sent(oauth.TOKEN)) == exchanges and len(codex.sent(oauth.DEVICE_TOKEN)) == len(steps)
    _advance(monkeypatch, 2)
    assert _poll(client, path, headers, operation_id).json() == last.json()
    assert len(codex.sent(oauth.DEVICE_TOKEN)) == len(steps)
    assert client.post(path + "models", params={"operation_id": operation_id}, headers=headers).status_code == 409
    assert _select(client, path, headers, operation, actor).status_code == 409
    assert client.post(path + "status", headers=headers).json()["connected"] is False
    with session_factory() as db:
        assert db.get(PlanLogin, pid).credentials is None
    assert _plan(session_factory) is None


def test_slow_down_and_code_expiry_follow_the_provider_interval(client, csrf_and_owner, session_factory, codex, routed, monkeypatch):
    csrf, _ = csrf_and_owner
    pid = uuid.UUID(_create_project(client, csrf)["id"])
    _codex(session_factory, pid)
    path = f"/api/v1/projects/{pid}/chatgpt/"
    headers = {"X-CSRF-Token": csrf}
    operation = _start(client, path, headers)
    operation_id = operation["operation_id"]
    codex.polls = ["slow_down", "pending"]
    slowed = _poll(client, path, headers, operation_id).json()
    assert slowed["state"] == "pending" and slowed["interval"] == 6 and slowed["user_code"] == "CODE-1"
    _advance(monkeypatch, 3)
    assert _poll(client, path, headers, operation_id).json()["interval"] == 6
    assert len(codex.sent(oauth.DEVICE_TOKEN)) == 1
    _advance(monkeypatch, 6)
    assert _poll(client, path, headers, operation_id).json()["state"] == "pending"
    assert len(codex.sent(oauth.DEVICE_TOKEN)) == 2
    _advance(monkeypatch, operation["expires_in"])
    expired = _poll(client, path, headers, operation_id).json()
    assert expired == {"state": "expired", "remaining_s": 0, "interval": 0, "error": "chatgpt_expired"}
    assert len(codex.sent(oauth.DEVICE_TOKEN)) == 2


def test_cancel_closes_the_login_and_revokes_staged_tokens(
    client, csrf_and_owner, session_factory, settings, codex, routed, monkeypatch
):
    csrf, _ = csrf_and_owner
    pid = uuid.UUID(_create_project(client, csrf)["id"])
    actor = _codex(session_factory, pid)
    path = f"/api/v1/projects/{pid}/chatgpt/"
    headers = {"X-CSRF-Token": csrf}
    cancel = {"operation_id": None}

    operation = _start(client, path, headers)
    cancel["operation_id"] = operation["operation_id"]
    codex.polls = ["pending"]
    assert _poll(client, path, headers, operation["operation_id"]).json()["state"] == "pending"
    cancelled = client.post(path + "cancel", json=cancel, headers=headers)
    assert cancelled.status_code == 200 and cancelled.json() == {"revocation_pending": False}
    assert not codex.revoked
    reply = _poll(client, path, headers, operation["operation_id"])
    assert reply.json() == {"state": "cancelled", "remaining_s": 0, "interval": 0, "error": "chatgpt_cancelled"}
    _advance(monkeypatch, 2)
    polls = len(codex.sent(oauth.DEVICE_TOKEN))
    assert _poll(client, path, headers, operation["operation_id"]).json() == reply.json()
    assert len(codex.sent(oauth.DEVICE_TOKEN)) == polls
    assert client.post(path + "cancel", json=cancel, headers=headers).json() == {"revocation_pending": False}
    assert client.post(path + "models", params={"operation_id": operation["operation_id"]}, headers=headers).status_code == 409
    assert _select(client, path, headers, operation, actor).status_code == 409
    assert _plan(session_factory) is None

    codex.polls = ["approve"]
    operation = _authorize(client, codex, path, headers, monkeypatch, polls=("approve",))
    cancel["operation_id"] = operation["operation_id"]
    with session_factory() as db:
        stored = oauth.unseal(settings, db.get(PlanLogin, pid).credentials)
    cancelled = client.post(path + "cancel", json=cancel, headers=headers)
    assert cancelled.status_code == 200 and cancelled.json() == {"revocation_pending": False}
    assert codex.revoked == [{"token": [stored["refresh_token"]], "token_type_hint": ["refresh_token"],
                              "client_id": [oauth.CLIENT_ID]}]
    assert _poll(client, path, headers, operation["operation_id"]).json()["state"] == "cancelled"
    with session_factory() as db:
        assert db.get(PlanLogin, pid).credentials is None
    assert _select(client, path, headers, operation, actor).status_code == 409 and _plan(session_factory) is None

    operation = _start(client, path, headers)
    with session_factory() as db:
        db.get(PlanLogin, pid).expires = utcnow() - timedelta(seconds=1)
        db.commit()
    closed = _poll(client, path, headers, operation["operation_id"])
    assert closed.status_code == 409 and closed.json()["reason_code"] == "chatgpt_state"


@pytest.mark.parametrize(("step", "state"), [("approve", "authorized"), ("pending", "pending")])
def test_parallel_tabs_poll_the_provider_once(client, csrf_and_owner, session_factory, codex, routed, step, state):
    csrf, _ = csrf_and_owner
    pid = uuid.UUID(_create_project(client, csrf)["id"])
    _codex(session_factory, pid)
    path = f"/api/v1/projects/{pid}/chatgpt/"
    headers = {"X-CSRF-Token": csrf}
    operation = _start(client, path, headers)
    codex.polls, codex.latency = [step], 0.5
    with ThreadPoolExecutor(2) as pool:
        replies = list(pool.map(lambda _: _poll(client, path, headers, operation["operation_id"]), range(2)))
    assert [reply.status_code for reply in replies] == [200, 200], [reply.text for reply in replies]
    assert {reply.json()["state"] for reply in replies} == {state}
    assert len(codex.sent(oauth.DEVICE_TOKEN)) == 1
    assert len(codex.sent(oauth.TOKEN)) == (1 if step == "approve" else 0)


def test_logout_restart_and_refresh_keep_the_binding(
    client, csrf_and_owner, session_factory, settings, codex, routed, monkeypatch
):
    csrf, _ = csrf_and_owner
    pid = uuid.UUID(_create_project(client, csrf)["id"])
    actor = _codex(session_factory, pid)
    path = f"/api/v1/projects/{pid}/chatgpt/"
    headers = {"X-CSRF-Token": csrf}
    monkeypatch.setattr(chat_session, "_post", lambda packet: client.post(
        chat_session.PATH, content=packet, headers={"Host": "api:8000"}))
    operation = _authorize(client, codex, path, headers, monkeypatch)
    assert _select(client, path, headers, operation, actor).status_code == 200
    stored = oauth.unseal(settings, _plan(session_factory).credentials)

    assert client.post("/api/v1/auth/logout", headers=headers).status_code == 200
    assert client.get("/api/v1/auth/me").status_code == 401
    headers["X-CSRF-Token"] = _login(client, email=OWNER_EMAIL, password=OWNER_PASSWORD)
    assert client.post(path + "status", headers=headers).json()["connected"] is True
    assert not codex.revoked and len(codex.grants) == 1

    restarted = create_app(settings)
    with TestClient(restarted) as fresh:
        fresh.cookies.update(client.cookies)
        monkeypatch.setattr(chat_session, "_post", lambda packet: fresh.post(
            chat_session.PATH, content=packet, headers={"Host": "api:8000"}))
        assert fresh.post(path + "status", headers=headers).json()["connected"] is True
        plan = _plan(session_factory)
        assert chat_session.lookup(settings, plan, "check") is True
        assert chat_session.lookup(settings, plan, "access") == stored["access_token"]
        assert len(codex.grants) == 1

        with session_factory() as db:
            current = db.scalar(select(ChatPlan))
            current.credentials = oauth.seal(settings, {**stored, "expires": 0})
            db.commit()
        plan = _plan(session_factory)
        token = chat_session.lookup(settings, plan, "access")
        renewed = oauth.unseal(settings, _plan(session_factory).credentials)
        assert token not in (stored["access_token"], plan.credentials)
        assert renewed == {**stored, "access_token": token, "refresh_token": "refreshed-2", "id_token": None,
                           "expires": jwt.decode(token, options={"verify_signature": False})["exp"]}
        assert codex.grants[-1] == {"grant_type": ["refresh_token"], "refresh_token": [stored["refresh_token"]],
                                    "client_id": [oauth.CLIENT_ID]}

        codex.tokens = [(400, {"error": "invalid_grant"})]
        with session_factory() as db:
            current = db.scalar(select(ChatPlan))
            current.credentials = oauth.seal(settings, {**renewed, "expires": 0})
            db.commit()
        with pytest.raises(DomainError) as denied:
            chat_session.lookup(settings, _plan(session_factory), "access")
        assert denied.value.reason_code == "chatgpt_not_connected"
        assert fresh.post(path + "status", headers=headers).json()["connected"] is False
        plan = _plan(session_factory)
        assert plan.consent_at is None
        assert oauth.unseal(settings, plan.credentials) == {"client_id": oauth.CLIENT_ID, "sub": codex.sub,
                                                            "account_id": "acct-synthetic"}


def test_disconnect_revokes_remotely_and_keeps_the_local_cleanup_offline_safe(
    client, csrf_and_owner, session_factory, settings, codex, routed, monkeypatch
):
    csrf, _ = csrf_and_owner
    pid = uuid.UUID(_create_project(client, csrf)["id"])
    actor = _codex(session_factory, pid)
    path = f"/api/v1/projects/{pid}/chatgpt/"
    headers = {"X-CSRF-Token": csrf}
    monkeypatch.setattr(chat_session, "_post", lambda packet: client.post(
        chat_session.PATH, content=packet, headers={"Host": "api:8000"}))
    operation = _authorize(client, codex, path, headers, monkeypatch)
    assert _select(client, path, headers, operation, actor).status_code == 200
    stored = oauth.unseal(settings, _plan(session_factory).credentials)

    disconnected = client.post(path + "disconnect", headers=headers)
    assert disconnected.status_code == 200 and disconnected.json() == {"connected": False}
    assert codex.revoked == [{"token": [stored["refresh_token"]], "token_type_hint": ["refresh_token"],
                              "client_id": [oauth.CLIENT_ID]}]
    status = client.post(path + "status", headers=headers).json()
    assert status == {"provider_id": str(_plan(session_factory).provider_id), "enabled": True, "connected": False,
                      "model": "gpt-synthetic", "participant_id": str(actor), "revision": status["revision"],
                      "reason": None, "account_email": None, "plan_type": None}
    plan = _plan(session_factory)
    assert plan.consent_at is None
    assert oauth.unseal(settings, plan.credentials) == {"client_id": oauth.CLIENT_ID, "sub": codex.sub,
                                                        "account_id": "acct-synthetic"}
    with pytest.raises(DomainError) as denied:
        chat_session.lookup(settings, plan, "check")
    assert denied.value.reason_code == "chatgpt_not_connected"
    assert client.get("/api/v1/auth/me").status_code == 200

    codex.revoke_reply = (500, None)
    revision = client.post(path + "status", headers=headers).json()["revision"]
    operation = _authorize(client, codex, path, headers, monkeypatch)
    assert _select(client, path, headers, operation, actor, revision=revision).status_code == 200
    pending = client.post(path + "disconnect", headers=headers)
    assert pending.status_code == 200 and pending.json() == {"connected": False, "revocation_pending": True}
    assert client.post(path + "status", headers=headers).json()["connected"] is False
    assert client.get("/api/v1/auth/me").status_code == 200

    operation = _start(client, path, headers)
    assert client.post(path + "disconnect", headers=headers).json() == {"connected": False}
    closed = _poll(client, path, headers, operation["operation_id"])
    assert closed.status_code == 409 and closed.json()["reason_code"] == "chatgpt_state"


def test_relogin_with_another_account_is_refused(client, csrf_and_owner, session_factory, settings, codex, routed, monkeypatch):
    csrf, _ = csrf_and_owner
    pid = uuid.UUID(_create_project(client, csrf)["id"])
    actor = _codex(session_factory, pid)
    path = f"/api/v1/projects/{pid}/chatgpt/"
    headers = {"X-CSRF-Token": csrf}
    codex.sub = "user-a"
    operation = _authorize(client, codex, path, headers, monkeypatch)
    assert _select(client, path, headers, operation, actor).status_code == 200

    codex.sub = "user-b"
    codex.polls = ["approve"]
    operation = _start(client, path, headers)
    reply = _poll(client, path, headers, operation["operation_id"])
    assert reply.json() == {"state": "failed", "remaining_s": 0, "interval": 0, "error": "chatgpt_account_changed"}
    with session_factory() as db:
        assert db.get(PlanLogin, pid).credentials is None
    assert oauth.unseal(settings, _plan(session_factory).credentials)["sub"] == "user-a"
    assert client.post(path + "status", headers=headers).json()["connected"] is True

    codex.sub = "user-a"
    operation = _authorize(client, codex, path, headers, monkeypatch)
    revision = client.post(path + "status", headers=headers).json()["revision"]
    assert _select(client, path, headers, operation, actor, model="gpt-mini").status_code == 409
    switched = _select(client, path, headers, operation, actor, model="gpt-mini", revision=revision)
    assert switched.status_code == 200 and switched.json() == {"connected": True, "model": "gpt-mini"}
    current = client.post(path + "status", headers=headers).json()
    assert current["model"] == "gpt-mini" and current["revision"] != revision and current["connected"] is True


def test_start_reports_provider_and_configuration_failures(
    client, csrf_and_owner, session_factory, settings, codex, routed, monkeypatch
):
    csrf, _ = csrf_and_owner
    pid = uuid.UUID(_create_project(client, csrf)["id"])
    _codex(session_factory, pid)
    path = f"/api/v1/projects/{pid}/chatgpt/"
    headers = {"X-CSRF-Token": csrf}
    codex.codes = [(500, None)]
    sleeps = []
    with monkeypatch.context() as patch:
        patch.setattr(time, "sleep", sleeps.append)
        failed = client.post(path + "start", json={"consent": True}, headers=headers)
    assert failed.status_code == 409 and failed.json()["reason_code"] == "chatgpt_auth"
    assert sleeps == [2, 4] and len(codex.sent(oauth.USERCODE)) == 3
    closed = _poll(client, path, headers, failed.headers["x-operation-id"])
    assert closed.status_code == 409 and closed.json()["reason_code"] == "chatgpt_state"
    codex.codes = [(429, None)]
    with monkeypatch.context() as patch:
        patch.setattr(time, "sleep", sleeps.append)
        limited = client.post(path + "start", json={"consent": True}, headers=headers)
    assert limited.status_code == 409 and limited.json()["reason_code"] == "chatgpt_rate_limited"
    audit = client.get("/api/v1/logs", params={"tab": "audit", "project": pid}, headers=headers).json()["items"]
    assert sorted((row["stage"], row["outcome"], row["data"]["reason"]) for row in audit
                  if row["stage"].startswith("chatgpt.")) == [
        ("chatgpt.start", "deny", "chatgpt_auth"), ("chatgpt.start", "deny", "chatgpt_rate_limited")]

    settings.gateway_egress_proxy = ""
    unavailable = client.post(path + "start", json={"consent": True}, headers=headers)
    assert unavailable.status_code == 503 and unavailable.json()["reason_code"] == "chatgpt_proxy_required"
    status = client.post(path + "status", headers=headers).json()
    assert (status["enabled"], status["reason"], status["connected"]) == (False, "chatgpt_proxy_required", False)
    settings.gateway_egress_proxy, settings.app_secret_key = "http://proxy.test:8080", ""
    disabled = client.post(path + "start", json={"consent": True}, headers=headers)
    assert disabled.status_code == 403 and disabled.json()["reason_code"] == "chatgpt_disabled"
    status = client.post(path + "status", headers=headers).json()
    assert (status["enabled"], status["reason"]) == (False, "secret_key_missing")
    settings.app_secret_key = "unit-test-secret-key-for-device-login"
    monkeypatch.setattr(plan_chat, "parser", lambda: oauth.deny("chatgpt_stream_unavailable", 503))
    assert client.post(path + "start", json={"consent": True}, headers=headers).status_code == 503
    status = client.post(path + "status", headers=headers).json()
    assert (status["enabled"], status["reason"]) == (False, "chatgpt_stream_unavailable")


def test_plan_provider_lists_account_auth_and_counts_its_models(client, csrf_and_owner, session_factory, codex, routed, monkeypatch):
    """The listing shows a chatgpt_plan provider with its own auth method and
    model counters: one model exists (created by the binding) and it is enabled."""
    csrf, _ = csrf_and_owner
    path, headers, plan = _connected_plan(client, csrf, session_factory, codex, monkeypatch)

    listed = client.get("/api/v1/model-providers").json()["providers"]
    assert [(p["id"], p["kind"], p["auth_method"], p["auth_methods"]) for p in listed] == [
        (str(plan.provider_id), "chatgpt_plan", "siwc", ["account", "api_key"])
    ]
    assert listed[0]["project_id"] == str(plan.project_id)
    assert (listed[0]["models_total"], listed[0]["models_enabled"]) == (1, 1)
    assert listed[0]["has_api_key"] is False and listed[0]["masked_api_key"] is None

    toggled = client.patch(
        f"/api/v1/model-providers/{plan.provider_id}",
        json={"is_enabled": False},
        headers=headers,
    )
    assert toggled.status_code == 200, toggled.text
    assert toggled.json()["provider"]["is_enabled"] is False
    assert toggled.json()["provider"]["auth_methods"] == ["account", "api_key"]
    assert (toggled.json()["provider"]["models_total"], toggled.json()["provider"]["models_enabled"]) == (1, 1)
    assert toggled.json()["provider"]["project_id"] == str(plan.project_id)
    assert client.post(path + "status", headers=headers).json()["connected"] is True


@pytest.mark.parametrize("catalog_failure", [False, True])
def test_provider_login_without_project(client, csrf_and_owner, session_factory, settings, codex, routed,
                                        catalog_failure):
    csrf, _ = csrf_and_owner
    headers = {"X-CSRF-Token": csrf}
    path = f"/api/v1/model-accounts/{uuid.UUID(int=0)}/"
    assert client.post(path + "start", json={"consent": False}, headers=headers).status_code == 422
    started = client.post(path + "start", json={"consent": True}, headers=headers)
    assert started.status_code == 200, started.text
    assert started.headers["cache-control"] == "no-store"
    op = started.json()["operation_id"]
    assert _poll(client, path, headers, op).json()["state"] == "authorized"
    if catalog_failure:
        codex.models = None
    body = {"operation_id": op, "name": "Synthetic", "timeout_seconds": 25}
    complete = client.post(path + "finish", json=body, headers=headers)
    assert complete.status_code == 200, complete.text
    assert complete.json()["catalog_ok"] is not catalog_failure
    assert client.post(path + "finish", json=body, headers=headers).status_code >= 400
    plan = _plan(session_factory)
    assert plan.project_id is None and plan.colleague_id is None
    account = f"/api/v1/model-accounts/{plan.provider_id}/"
    status = client.post(account + "status", headers=headers)
    assert status.json()["connected"] is True
    assert "access_token" not in status.text
    assert "@" not in (status.json()["account_email"] or "") or "***@" in status.json()["account_email"]
    assert client.post(account + "disconnect").status_code == 403
    assert client.post(account + "status", headers=headers).json()["connected"]
    with session_factory.begin() as db:
        current = db.get(ChatPlan, plan.provider_id)
        saved = oauth.unseal(settings, current.credentials)
        current.credentials = oauth.seal(settings, {**saved, "expires": 0})
    codex.models = [{"slug": "one-more", "visibility": "list"}]
    check = client.post(f"/api/v1/model-providers/{plan.provider_id}/test", headers=headers)
    assert check.status_code == 200 and check.json()["ok"], check.text
    assert check.json()["models_discovered"] == 1
    assert codex.grants[-1]["grant_type"] == ["refresh_token"]
    with session_factory() as db:
        models = db.scalars(select(ModelConfig).where(ModelConfig.provider_id == plan.provider_id)).all()
        assert len(models) == (0 if catalog_failure else 2)
        assert not any(m.is_enabled for m in models)
    assert client.post(account + "disconnect", headers=headers).json()["connected"] is False
    assert not client.post(account + "status", headers=headers).json()["connected"]


def test_change_method_in_place(client, csrf_and_owner, session_factory, codex, routed):
    headers = {"X-CSRF-Token": csrf_and_owner[0]}
    url = "/api/v1/model-providers"
    key = dict(name="Fixture", kind="openai_responses", base_url="https://fixture.invalid/v1", api_key="fixture")
    created = client.post(url, json=key, headers=headers)
    assert created.status_code == 201, created.text
    provider_id = created.json()["provider"]["id"]
    path = f"/api/v1/model-accounts/{provider_id}/"
    url += "/" + provider_id

    def start():
        res = client.post(path+"start", json={"consent": True}, headers=headers)
        assert res.status_code == 200, res.text
        return {"operation_id": res.json()["operation_id"]}

    op = start()
    assert client.post(path+"cancel", json=op, headers=headers).status_code == 200
    assert client.get("/api/v1/model-providers").json()["providers"][0]["has_api_key"]
    op = start()
    assert _poll(client, path, headers, op["operation_id"]).json()["state"] == "authorized"
    result = client.post(path+"finish", json={**op, "name": "Fixture"}, headers=headers)
    assert result.status_code == 200, result.text
    assert result.json()["provider_id"] == provider_id
    assert client.post(path+"status", headers=headers).json()["connected"]
    assert client.patch(url, json=key, headers=headers).status_code == 403
    assert client.patch(url, json={**key, "api_key": "", "switch_to_key": True}, headers=headers).status_code == 422
    assert client.post(path+"status", headers=headers).json()["connected"]
    pending = start()
    assert client.post(path+"disconnect", headers=headers).status_code == 200
    assert client.post(path+"finish", json={**pending, "name": "Fixture"}, headers=headers).status_code >= 400
    assert _plan(session_factory).credentials is None
    changed = client.patch(url, json={**key, "switch_to_key": True}, headers=headers)
    assert changed.status_code == 200, changed.text
    assert changed.json()["provider"]["has_api_key"]
    assert changed.json()["provider"]["id"] == provider_id
    assert len(client.get("/api/v1/model-providers").json()["providers"]) == 1
    assert len(client.get("/api/v1/model-configs").json()["configs"]) == 2


def test_connected_account_can_assign_another_colleague_without_login(client, csrf_and_owner, session_factory, settings, codex, routed, monkeypatch):
    csrf, _ = csrf_and_owner
    _, headers, plan = _connected_plan(client, csrf, session_factory, codex, monkeypatch)
    path = f"/api/v1/model-accounts/{plan.provider_id}/"
    initial = client.post(path+"status", headers=headers).json()
    assert initial["connected"]
    before = len(codex.requests)
    config = next(c for c in client.get("/api/v1/model-configs").json()["configs"]
                  if c["provider_id"] == str(plan.provider_id) and c["is_enabled"])
    body = {"name": "Second", "handle": "second", "role": "developer",
            "model_config_id": config["id"], "persona_text": "You are Second."}
    url = "/api/v1/colleagues"
    assert client.post(url, json=body).status_code == 403
    other_id = uuid.UUID(_create_participant(client, csrf))
    with session_factory.begin() as db:
        upsert_membership(db, participant_id=other_id, scope_kind="instance",
                          scope_id=None, role="admin", now=utcnow())
    with TestClient(client.app) as other:
        token = _login(other, email=OTHER_EMAIL, password=OTHER_PASSWORD)
        denied = other.post(url, json=body, headers={"X-CSRF-Token": token})
        assert denied.status_code == 403 and denied.json()["reason_code"] == "chatgpt_access"
    created = client.post(url, json=body, headers=headers)
    assert created.status_code == 201, created.text
    ident = created.json()["colleague"]["id"]
    revision = {"model_config_id": config["id"], "persona_text": "Updated"}
    assert client.post(f"{url}/{ident}/revisions", json=revision, headers=headers).status_code == 201
    assert len(codex.requests) == before
    assert client.post(path+"disconnect", headers=headers).status_code == 200
    assert client.post(f"{url}/{ident}/revisions", json=revision, headers=headers).status_code in (403, 422)
