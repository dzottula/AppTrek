import json
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from types import SimpleNamespace
from urllib.parse import parse_qs

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa

from app.config import Settings
from app.core.errors import DomainError
from app.services import chat_oauth as oauth

SETTINGS = dict(database_url="postgresql://localhost/test", app_secret_key="test-key",
                gateway_egress_proxy="http://proxy.test:8080")
APPROVAL = {"authorization_code": "code-1", "code_verifier": "verifier-1"}
CODE = {"device_auth_id": "device-1", "user_code": "ABCD-EFGH", "interval": "5",
        "expires_at": "2032-01-01T00:15:00+00:00"}
CODE_EPOCH = datetime(2032, 1, 1, 0, 15, tzinfo=timezone.utc).timestamp()


def _reply(spec, request):
    if spec == "network":
        raise httpx.ConnectError("synthetic", request=request)
    status, body = spec if isinstance(spec, tuple) else (spec, None)
    return httpx.Response(status, json=body) if body is not None else httpx.Response(status)


class Provider:
    """Scripted auth.openai.com: a synthetic RSA key and queued replies (the last one repeats)."""

    def __init__(self):
        self.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.other = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.jwks = [{"kid": "test", **jwt.algorithms.RSAAlgorithm.to_jwk(self.key.public_key(), as_dict=True)}]
        self.codes = [(200, CODE)]
        self.polls = [(200, APPROVAL)]
        self.tokens = []
        self.access = self.id_token = None
        self.calls = []

    def token(self, kid="test", algorithm="RS256", signing=None, **claims):
        payload = {"sub": "user", "iss": oauth.ISSUER, "iat": int(time.time()), "exp": int(time.time()) + 864000,
                   "aud": [oauth.RESOURCE], oauth.AUTH_CLAIM: {"chatgpt_account_id": "acct", "chatgpt_plan_type": "pro",
                                                              "chatgpt_data_residency": "eu"}}
        for name, value in claims.items():
            if value is ...:
                payload.pop(name)
            else:
                payload[name] = value
        return jwt.encode(payload, signing or self.key, algorithm=algorithm, headers={"kid": kid})

    def __call__(self, request):
        self.calls.append(request)
        assert request.headers["user-agent"] == "AppTrek/0.12"
        url = str(request.url)
        queue = {oauth.USERCODE: self.codes, oauth.DEVICE_TOKEN: self.polls, oauth.TOKEN: self.tokens}.get(url)
        if url == oauth.JWKS:
            return httpx.Response(200, json={"keys": self.jwks})
        if queue is not None and queue:
            return _reply(queue[min(len([c for c in self.calls if str(c.url) == url]) - 1, len(queue) - 1)], request)
        if url == oauth.TOKEN:
            refresh = parse_qs(request.content.decode())["grant_type"] == ["refresh_token"]
            grant = dict(token_type="Bearer", access_token=self.access or self.token(),
                         refresh_token="refreshed" if refresh else "original", expires_in=3600, scope="openid offline_access")
            if self.id_token is not None:
                grant["id_token"] = self.id_token
            return httpx.Response(200, json=grant)
        raise AssertionError(str(request.url))

    def sent(self, url):
        return [c for c in self.calls if str(c.url) == url]


def test_enabled_needs_secret_key_and_proxy_only():
    assert oauth.enabled(Settings(**SETTINGS))
    assert not oauth.enabled(Settings(**{**SETTINGS, "gateway_egress_proxy": " "}))
    assert not oauth.enabled(Settings(**{**SETTINGS, "app_secret_key": ""}))
    assert oauth.enabled(Settings(**SETTINGS, chatgpt_local_origin="http://127.0.0.1:5173"))


def test_device_code_is_polled_exchanged_and_refreshed():
    provider = Provider()
    provider.polls = [(403, None), (429, None), (200, APPROVAL)]
    with httpx.Client(transport=httpx.MockTransport(provider)) as client:
        code = oauth.device_request(client)
        assert code == {"device_auth_id": "device-1", "user_code": "ABCD-EFGH", "interval": 5, "expires_at": CODE_EPOCH}
        assert json.loads(provider.sent(oauth.USERCODE)[0].content) == {"client_id": oauth.CLIENT_ID}
        assert oauth.device_poll(client, code["device_auth_id"], code["user_code"]) == ("pending", None)
        assert oauth.device_poll(client, code["device_auth_id"], code["user_code"]) == ("slow_down", None)
        state, approval = oauth.device_poll(client, code["device_auth_id"], code["user_code"])
        assert state == "approved" and approval == APPROVAL
        assert [json.loads(c.content) for c in provider.sent(oauth.DEVICE_TOKEN)] == [
            {"device_auth_id": "device-1", "user_code": "ABCD-EFGH"}] * 3
        saved = oauth.device_exchange(client, approval)
        assert {k: saved[k] for k in ("client_id", "sub", "account_id", "plan_type", "email", "scope", "refresh_token",
                                      "id_token", "earliest_refresh_at")} == {
            "client_id": oauth.CLIENT_ID, "sub": "user", "account_id": "acct", "plan_type": "pro", "email": None,
            "scope": "openid offline_access", "refresh_token": "original", "id_token": None, "earliest_refresh_at": None}
        claims = jwt.decode(saved["access_token"], options={"verify_signature": False})
        assert saved["access_token"].count(".") == 2 and saved["expires"] == claims["exp"] > time.time() + 863_000
        assert parse_qs(provider.sent(oauth.TOKEN)[-1].content.decode()) == {
            "grant_type": ["authorization_code"], "code": ["code-1"], "code_verifier": ["verifier-1"],
            "redirect_uri": [oauth.REDIRECT_URI], "client_id": [oauth.CLIENT_ID]}
        renewed = oauth.refresh(client, saved)
        assert parse_qs(provider.sent(oauth.TOKEN)[-1].content.decode()) == {
            "grant_type": ["refresh_token"], "refresh_token": ["original"], "client_id": [oauth.CLIENT_ID]}
        assert renewed == {**saved, "refresh_token": "refreshed"}
        with pytest.raises(DomainError) as later:
            oauth.refresh(client, {**saved, "earliest_refresh_at": time.time() + 60})
        assert later.value.reason_code == "chatgpt_refresh_later"
        headers = oauth.codex_headers(renewed["access_token"])
        assert headers == {"Authorization": "Bearer " + renewed["access_token"], "User-Agent": "AppTrek/0.12",
                           "ChatGPT-Account-ID": "acct", "x-openai-internal-codex-residency": "eu"}
    compute = {oauth.AUTH_CLAIM: {"chatgpt_account_id": "acct", "chatgpt_compute_residency": "us"}}
    assert oauth.codex_headers(provider.token(**compute))["x-openai-internal-codex-residency"] == "us"
    bare = {oauth.AUTH_CLAIM: {"chatgpt_account_id": "acct"}}
    assert "x-openai-internal-codex-residency" not in oauth.codex_headers(provider.token(**bare))
    with pytest.raises(DomainError) as stale:
        oauth.codex_headers(provider.token(exp=int(time.time()) - oauth.LEEWAY - 5))
    assert stale.value.reason_code == "chatgpt_auth"
    assert oauth.codex_headers(provider.token(exp=int(time.time()) - 5))["ChatGPT-Account-ID"] == "acct"


def test_account_email_comes_from_the_id_token_then_the_access_token():
    profile = {oauth.PROFILE_CLAIM: {"email": "access@example.invalid"}}
    provider = Provider()
    provider.access = provider.token(**profile)
    with httpx.Client(transport=httpx.MockTransport(provider)) as client:
        assert oauth.device_exchange(client, APPROVAL)["email"] == "access@example.invalid"
        provider.id_token = provider.token(aud=oauth.CLIENT_ID, email="id@example.invalid")
        assert oauth.device_exchange(client, APPROVAL)["email"] == "id@example.invalid"
        # A malformed address is dropped rather than stored or repaired.
        for malformed in ("not an address", "a@b\r\n", " a@b.invalid", "x@y\n", ["x@y"], 42, ""):
            provider.id_token = provider.token(aud=oauth.CLIENT_ID, email=malformed)
            assert oauth.device_exchange(client, APPROVAL)["email"] == "access@example.invalid"
        provider.id_token = None
        provider.access = provider.token(**{oauth.PROFILE_CLAIM: {"email": "line\nbreak@example.invalid"}})
        assert oauth.device_exchange(client, APPROVAL)["email"] is None
        provider.access = provider.token(**{oauth.PROFILE_CLAIM: "owner@example.invalid"})
        assert oauth.device_exchange(client, APPROVAL)["email"] is None
    assert oauth._email(None, {"email": "a@b.invalid"}, {"email": "c@d.invalid"}) == "a@b.invalid"


def test_refresh_keeps_the_account_known_to_the_binding():
    provider = Provider()
    provider.access = provider.token()
    old = dict(client_id=oauth.CLIENT_ID, sub="user", account_id="acct", plan_type="pro",
               email="kept@example.invalid", access_token="old", refresh_token="stale", expires=0)
    with httpx.Client(transport=httpx.MockTransport(provider)) as client:
        renewed = oauth.refresh(client, old)
        assert (renewed["email"], renewed["plan_type"]) == ("kept@example.invalid", "pro")
        old.update(refresh_token=renewed["refresh_token"], email="stale@example.invalid")
        provider.access = provider.token(**{oauth.PROFILE_CLAIM: {"email": "fresh@example.invalid"}},
                                         **{oauth.AUTH_CLAIM: {"chatgpt_account_id": "acct",
                                                               "chatgpt_plan_type": "team"}})
        renewed = oauth.refresh(client, old)
        assert (renewed["email"], renewed["plan_type"]) == ("fresh@example.invalid", "team")


def test_exchange_accepts_a_token_without_audience_and_checks_the_id_token():
    provider = Provider()
    provider.access = provider.token(aud=...)
    with httpx.Client(transport=httpx.MockTransport(provider)) as client:
        assert oauth.device_exchange(client, APPROVAL)["sub"] == "user"
        provider.access, provider.id_token = provider.token(), provider.token(aud=oauth.CLIENT_ID)
        saved = oauth.device_exchange(client, APPROVAL)
        assert saved["id_token"] == provider.id_token and saved["account_id"] == "acct"
        provider.id_token = provider.token(aud=oauth.CLIENT_ID, sub="someone-else")
        with pytest.raises(DomainError) as changed:
            oauth.device_exchange(client, APPROVAL)
        assert changed.value.reason_code == "chatgpt_account_changed"


@pytest.mark.parametrize("variant", ["wrong_signature", "unknown_key", "algorithm_confusion", "wrong_issuer", "expired",
    "wrong_audience", "missing_sub", "missing_exp", "no_account", "account_unprintable", "id_wrong_signature",
    "id_wrong_audience", "id_expired"])
def test_exchange_rejects_invalid_tokens(variant):
    provider = Provider()
    provider.access, provider.id_token = provider.token(), provider.token(aud=oauth.CLIENT_ID)
    if variant == "wrong_signature":
        provider.access = provider.token(signing=provider.other)
    elif variant == "unknown_key":
        provider.access = provider.token(kid="retired")
    elif variant == "algorithm_confusion":
        provider.access = provider.token(algorithm="HS256", signing="synthetic-hs256-secret-key-for-tests-0123456789")
    elif variant == "wrong_issuer":
        provider.access = provider.token(iss="https://issuer.invalid")
    elif variant == "expired":
        provider.access = provider.token(exp=int(time.time()) - 3600)
    elif variant == "wrong_audience":
        provider.access = provider.token(aud="other-api")
    elif variant == "missing_sub":
        provider.access = provider.token(sub=...)
    elif variant == "missing_exp":
        provider.access = provider.token(exp=...)
    elif variant == "no_account":
        provider.access = provider.token(**{oauth.AUTH_CLAIM: {"chatgpt_plan_type": "pro"}})
    elif variant == "account_unprintable":
        provider.access = provider.token(**{oauth.AUTH_CLAIM: {"chatgpt_account_id": "acct\r\nx"}})
    elif variant == "id_wrong_signature":
        provider.id_token = provider.token(aud=oauth.CLIENT_ID, signing=provider.other)
    elif variant == "id_wrong_audience":
        provider.id_token = provider.token(aud="other-client")
    elif variant == "id_expired":
        provider.id_token = provider.token(aud=oauth.CLIENT_ID, exp=int(time.time()) - 3600)
    with httpx.Client(transport=httpx.MockTransport(provider)) as client:
        with pytest.raises(DomainError):
            oauth.device_exchange(client, APPROVAL)
    assert len(provider.sent(oauth.JWKS)) == 1


@pytest.mark.parametrize(("spec", "expected"), [
    ((403, None), ("pending", None)), ((404, None), ("pending", None)), ((429, None), ("slow_down", None)),
    ((400, {"error": "access_denied"}), ("denied", None)), ((400, {"error": "expired_token"}), ("expired", None)),
    ((400, {"error": "other"}), ("error", None)), ((500, None), ("error", None)), ((530, None), ("error", None)),
    ((200, {"authorization_code": "code-1"}), ("error", None)), ("network", ("error", None)),
])
def test_poll_states(spec, expected):
    provider = Provider()
    provider.polls = [spec]
    with httpx.Client(transport=httpx.MockTransport(provider)) as client:
        assert oauth.device_poll(client, "device-1", "ABCD-EFGH") == expected


@pytest.mark.parametrize(("codes", "pauses", "reason"), [
    ([(429, None), (530, None), (200, CODE)], [2, 4], None),
    ([500, "network", (200, CODE)], [2, 4], None),
    ([(503, None), 500, 530], [2, 4], "chatgpt_auth"),
    ([429, 429, 429], [2, 4], "chatgpt_rate_limited"),
    ([400], [], "chatgpt_auth"), ([(403, {"error": "access_denied"})], [], "chatgpt_auth"),
    ([(200, {"device_auth_id": "device-1"})], [], "chatgpt_malformed"),
    ([(200, {**CODE, "expires_at": "not-a-date"})], [], "chatgpt_malformed"),
    ([(200, {**CODE, "interval": "soon"})], [], "chatgpt_malformed"),
])
def test_device_request_retries_only_transient_failures(codes, pauses, reason):
    provider = Provider()
    provider.codes = codes
    sleeps = []
    with httpx.Client(transport=httpx.MockTransport(provider)) as client:
        if reason:
            with pytest.raises(DomainError) as denied:
                oauth.device_request(client, pause=sleeps.append)
            assert denied.value.reason_code == reason
        else:
            assert oauth.device_request(client, pause=sleeps.append)["user_code"] == "ABCD-EFGH"
    assert sleeps == pauses
    assert len(provider.sent(oauth.USERCODE)) == len(pauses) + 1


@pytest.mark.parametrize(("spec", "reason"), [
    ((400, {"error": "invalid_grant"}), "chatgpt_revoked"), ((401, {"error": "invalid_grant"}), "chatgpt_revoked"),
    ((400, {"error": "other"}), "chatgpt_auth"), ((429, None), "chatgpt_rate_limited"),
    ((200, {"token_type": "Bearer", "access_token": "only"}), "chatgpt_auth"), ("network", "chatgpt_auth"),
])
def test_refresh_and_exchange_reject_failed_grants(spec, reason):
    provider = Provider()
    provider.tokens = [spec]
    saved = dict(client_id=oauth.CLIENT_ID, sub="user", account_id="acct", access_token="old", refresh_token="stale", expires=0)
    with httpx.Client(transport=httpx.MockTransport(provider)) as client:
        with pytest.raises(DomainError) as denied:
            oauth.refresh(client, saved)
        assert denied.value.reason_code == reason
        with pytest.raises(DomainError) as denied:
            oauth.device_exchange(client, APPROVAL)
        assert denied.value.reason_code == "chatgpt_auth" if reason == "chatgpt_revoked" else reason
    assert len(provider.sent(oauth.JWKS)) == 0


def test_worker_session_refresh_replay_and_reset(monkeypatch):
    from app.services import chat_session, plan_chat

    settings = Settings(database_url="postgresql://db/test", app_secret_key="test-key")
    plan = SimpleNamespace(provider_id=uuid.uuid4(), consent_at=datetime.now(timezone.utc))
    plan.credentials = oauth.seal(settings, {"expires": 0, "access_token": "old", "refresh_token": "old-refresh"})

    @contextmanager
    def transaction():
        yield SimpleNamespace(get=lambda *args, **kwargs: plan)

    sessions = chat_session.Sessions(SimpleNamespace(begin=transaction))
    key = chat_session.generation(plan)
    replies = []
    def post(packet):
        data = sessions.answer(settings, packet)
        assert b"new-access" not in data and b"new-refresh" not in data
        replies.append(httpx.Response(200, content=data, request=httpx.Request("POST", chat_session.API)))
        return replies[-1]
    monkeypatch.setattr(chat_session, "_post", post)
    calls = []
    def refresh(client, saved):
        calls.append(saved["refresh_token"])
        return dict(access_token="new-access", refresh_token="new-refresh", expires=time.time()+300)
    monkeypatch.setattr(plan_chat, "auth_client", lambda _: httpx.Client(transport=httpx.MockTransport(lambda r: None)))
    monkeypatch.setattr(oauth, "refresh", refresh)
    for _ in range(2):
        assert chat_session.lookup(settings, plan, "access") == "new-access"
    assert calls == ["old-refresh"]
    monkeypatch.setattr(chat_session, "_post", lambda packet: replies[0])
    with pytest.raises(DomainError):
        chat_session.lookup(settings, plan, "access")
    assert "new-refresh" not in plan.credentials
    assert oauth.unseal(settings, plan.credentials)["refresh_token"] == "new-refresh"
    plan.credentials = oauth.seal(settings, dict(client_id="cid", sub="s", access_token="expired",
                                                expires=0, refresh_token="revoked"))
    monkeypatch.setattr(oauth, "refresh", lambda *_: oauth.deny("chatgpt_revoked"))
    with pytest.raises(DomainError):
        sessions.persistent(settings, key, "access")
    assert plan.consent_at is None
    assert oauth.unseal(settings, plan.credentials) == {"client_id": "cid", "sub": "s"}
    with pytest.raises(DomainError):
        sessions.persistent(settings, key, "access")


def test_persistent_session_rotates_tokens_with_the_provider(monkeypatch):
    from app.services import chat_session, plan_chat

    settings = Settings(**SETTINGS)
    provider = Provider()
    plan = SimpleNamespace(provider_id=uuid.uuid4(), consent_at=datetime.now(timezone.utc))
    saved = dict(client_id=oauth.CLIENT_ID, sub="user", account_id="acct", plan_type="pro",
                 access_token=provider.token(exp=int(time.time()) - 1), refresh_token="original", expires=0)
    plan.credentials = oauth.seal(settings, saved)

    @contextmanager
    def transaction():
        yield SimpleNamespace(get=lambda *args, **kwargs: plan)

    sessions = chat_session.Sessions(SimpleNamespace(begin=transaction))
    key = chat_session.generation(plan)
    monkeypatch.setattr(plan_chat, "auth_client", lambda _: httpx.Client(transport=httpx.MockTransport(provider)))
    monkeypatch.setattr(chat_session, "_post", lambda packet: httpx.Response(200, content=sessions.answer(settings, packet),
                                                                            request=httpx.Request("POST", chat_session.API)))
    assert chat_session.lookup(settings, plan, "check") is True
    assert len(provider.sent(oauth.TOKEN)) == 0
    token = chat_session.lookup(settings, plan, "access")
    assert token != saved["access_token"] and token not in plan.credentials
    stored = oauth.unseal(settings, plan.credentials)
    assert stored == {**saved, "access_token": token, "refresh_token": "refreshed", "id_token": None, "email": None,
                      "expires": jwt.decode(token, options={"verify_signature": False})["exp"]}
    assert chat_session.lookup(settings, plan, "access") == token and len(provider.sent(oauth.TOKEN)) == 1
    stored.update(expires=0, refresh_token="revoked")
    plan.credentials = oauth.seal(settings, stored)
    provider.tokens = [(400, {"error": "invalid_grant"})]
    with pytest.raises(DomainError) as denied:
        chat_session.lookup(settings, plan, "access")
    assert denied.value.reason_code == "chatgpt_not_connected" and plan.consent_at is None
    assert oauth.unseal(settings, plan.credentials) == {"client_id": oauth.CLIENT_ID, "sub": "user", "account_id": "acct"}


def test_plan_catalog_filters_by_visibility_and_preserves_order(monkeypatch):
    from app.services import gateway, plan_chat
    provider = Provider()
    token = provider.token()
    settings = Settings(database_url="postgresql://localhost/test",
                        gateway_egress_proxy="http://proxy.test:8080")
    def serve(request):
        assert str(request.url) == "https://chatgpt.com/backend-api/codex/models?client_version=0.155.0"
        assert request.headers["authorization"] == "Bearer " + token
        assert request.headers["chatgpt-account-id"] == "acct"
        assert request.headers["x-openai-internal-codex-residency"] == "eu"
        assert request.headers["originator"] == "apptrek" and request.headers["user-agent"] == "AppTrek/0.12"
        return httpx.Response(200, json={"models": [
            {"slug": "z", "display_name": "Zed", "visibility": "list"},
            {"slug": "hidden", "visibility": "hide"},
            {"slug": "bad slug", "visibility": "list"},
            {"slug": "a", "visibility": "list"},
        ]})
    monkeypatch.setattr(gateway, "resolve_egress", lambda *_: None)
    monkeypatch.setattr(gateway, "_http_client", lambda *a, **k: httpx.Client(
        transport=httpx.MockTransport(serve)))
    assert list(plan_chat.discover(settings, token).items()) == [("z", "Zed"), ("a", "a")]


def test_plan_catalog_with_meta_reports_declared_context(monkeypatch):
    from app.services import gateway, plan_chat
    provider = Provider()
    token = provider.token()
    settings = Settings(database_url="postgresql://localhost/test",
                        gateway_egress_proxy="http://proxy.test:8080")

    def serve(request):
        return httpx.Response(200, json={"models": [
            {"slug": "big", "display_name": "Big", "visibility": "list",
             "max_context_window": 200000, "context_window": 100000},
            {"slug": "ctx", "visibility": "list", "context_window": 64000},
            {"slug": "plain", "visibility": "list"},
            {"slug": "hidden", "visibility": "hide", "max_context_window": 999999},
            {"slug": "bad slug", "visibility": "list", "max_context_window": 40000},
        ]})

    monkeypatch.setattr(gateway, "resolve_egress", lambda *_: None)
    monkeypatch.setattr(gateway, "_http_client", lambda *a, **k: httpx.Client(
        transport=httpx.MockTransport(serve)))
    names, meta = plan_chat.discover(settings, token, with_meta=True)
    assert names == {"big": "Big", "ctx": "ctx", "plain": "plain"}
    assert meta == {
        "big": {"display_name": "Big", "context_window_declared": 200000},
        "ctx": {"display_name": "ctx", "context_window_declared": 64000},
        "plain": {"display_name": "plain", "context_window_declared": None},
    }
    # Without ``with_meta`` the return stays the plain ``{slug: name}`` mapping.
    assert plan_chat.discover(settings, token) == {"big": "Big", "ctx": "ctx", "plain": "plain"}


def test_provider_diagnostic_never_echoes_credentials():
    from app.services.gateway import _extract_error_detail
    for value in ("Bearer sensitive", "unknown model key=secret", "debug payload"):
        response = httpx.Response(400, json={"error":{"message":value,"code":"secret"}})
        assert _extract_error_detail(response) in (None, "Unknown Model")


@pytest.mark.parametrize("body, label", [
    ({"error": {"code": "1211", "message": "Unknown Model, please check the model code."}}, "Unknown Model"),
    ({"error": {"code": 1211, "message": "arbitrary provider text"}}, "Unknown Model"),
    ({"error": {"code": "1113", "message": "synthetic balance message"}}, "Insufficient balance"),
    ({"code": "1113", "message": "arrears"}, "Insufficient balance"),
    ({"error": {"type": "insufficient_quota", "code": "insufficient_quota",
                "message": "You exceeded your current quota"}}, "Insufficient quota"),
    ({"error": {"message": "Insufficient balance for this account"}}, "Insufficient balance"),
    ({"error": {"message": "Model not found or Access denied"}}, "Model not found"),
    ({"error": {"message": "Rate limit exceeded: 10 rps"}}, "Rate limit exceeded"),
    ({"error": {"message": "Permission denied for model"}}, "Permission denied"),
    ({"error": {"message": "Invalid API key provided: sk-live-000"}}, "Invalid API key"),
    ({"error": {"message": "Incorrect API key provided: sk-live-000"}}, None),
    ({"error": {"message": "Bearer sk-live-000 is revoked"}}, None),
    ({"error": {"message": "debug payload", "code": "insufficient_quota_secret"}}, None),
    ({"error": "Invalid API key"}, None),
    ({"error": {"message": ["Invalid API key"]}}, None),
    ({"error": {"message": "Insufficient quota", "code": 1113}}, "Insufficient balance"),
])
def test_provider_error_detail_is_a_white_list_label(body, label):
    from app.services.gateway import _extract_error_detail
    assert _extract_error_detail(httpx.Response(400, json=body)) == label


def test_remote_revocation_checks_destination_and_uses_refresh_token(monkeypatch):
    from app.services import plan_chat
    calls = []
    endpoint = oauth.ISSUER + "/api/accounts/oauth/revoke"

    def handler(request):
        assert request.headers["user-agent"] == "AppTrek/0.12"
        if request.method == "GET":
            return httpx.Response(200, json=dict(issuer=oauth.ISSUER, revocation_endpoint=endpoint))
        calls.append(request)
        return httpx.Response(200)

    monkeypatch.setattr(plan_chat, "auth_client", lambda _: httpx.Client(transport=httpx.MockTransport(handler)))
    saved = dict(client_id="issued", refresh_token="fixture")
    assert oauth.revoke(None, saved)
    assert parse_qs(calls[0].content.decode()) == {
        "client_id":["issued"], "token":["fixture"], "token_type_hint":["refresh_token"]}
    endpoint = "https://other.invalid/revoke"
    assert not oauth.revoke(None, saved)
    assert len(calls) == 1


def test_request_text_targets_codex_backend_with_account_headers():
    from app.services import plan_chat
    provider = Provider()
    token = provider.token()
    calls = []
    complete = ('event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed",'
                '"output":[{"type":"message","content":[{"type":"output_text","text":"OK"}]}]}}\n\n')

    def handler(request):
        calls.append(request)
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, text=complete)

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        assert plan_chat.request_text(client, token, "example", [{"role": "system", "content": "test"},
            {"role": "user", "content": "ping"}], 256, session_id="11111111-2222-3333-4444-555555555555") == "OK"
        plan_chat.request_text(client, token, "example", [{"role": "system", "content": "test"},
            {"role": "user", "content": "ping"}], 256)
    request = calls[0]
    assert str(request.url) == "https://chatgpt.com/backend-api/codex/responses"
    assert "api.openai.com" not in str(request.url)
    assert request.headers["authorization"] == "Bearer " + token
    assert request.headers["accept"] == "text/event-stream"
    assert request.headers["originator"] == "apptrek" and request.headers["user-agent"] == "AppTrek/0.12"
    assert request.headers["chatgpt-account-id"] == "acct"
    assert request.headers["x-openai-internal-codex-residency"] == "eu"
    assert request.headers["session_id"] == "11111111-2222-3333-4444-555555555555"
    assert calls[1].headers["session_id"] == str(uuid.uuid5(uuid.NAMESPACE_URL, "apptrek/account/acct"))
    assert json.loads(request.content) == {"model": "example", "store": False, "stream": True,
                                           "instructions": "test", "input": [{"role": "user", "content": "ping"}]}
    assert "zstd" not in request.headers.get("accept-encoding", "")


@pytest.mark.parametrize(("status", "body", "reason"), [
    (429, "subscription_sharing_usage_limit_exceeded", "chatgpt_quota"), (429, "slow down", "chatgpt_rate_limited"),
    (401, "", "chatgpt_auth"), (403, "", "chatgpt_auth"), (500, "", "chatgpt_provider_error"),
])
def test_request_text_classifies_provider_errors(status, body, reason):
    from app.services import plan_chat
    provider = Provider()
    with httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(status, text=body))) as client:
        with pytest.raises(DomainError) as denied:
            plan_chat.request_text(client, provider.token(), "example", [{"role": "system", "content": "test"},
                                                                         {"role": "user", "content": "ping"}], 256)
    assert denied.value.reason_code == reason


@pytest.mark.parametrize("media", ["", "Text/Event-Stream; charset=UTF-8"])
def test_stream_media_requires_complete_sse(media):
    from app.services import plan_chat
    provider = Provider()
    headers = {"content-type": media} if media else {}

    def run(data):
        with httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(
                200, headers=headers, content=data.encode()))) as client:
            return plan_chat.request_text(client, provider.token(), "example", [
                {"role":"system","content":"test"}, {"role":"user","content":"ping"}], 256)
    complete = ('event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"OK"}]}]}}\n\n')
    assert run(complete) == "OK"
    for data in ("<html>error</html>", 'data: {"type":"response.output_text.delta","delta":"partial"}\n\n'):
        with pytest.raises(DomainError):
            run(data)
    headers["content-type"] = "text/html"
    with pytest.raises(DomainError):
        run(complete)
