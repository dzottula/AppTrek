import time
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa

from app.config import Settings
from app.core.errors import DomainError
from app.services import chat_oauth as oauth


def test_registration_and_signed_exchange():
    settings = Settings(database_url="postgresql://localhost/test", app_secret_key="test-key",
                        gateway_egress_proxy="http://proxy.test:8080", chatgpt_local_origin="http://127.0.0.1:5173")
    plan = SimpleNamespace(host_id="test", credentials=None)
    params = parse_qs(urlsplit(oauth.begin(settings, plan, "session", "boot")).query)
    attempt = oauth.unseal(settings, plan.pending)
    assert attempt["verifier"] not in str(params)
    assert params["code_challenge_method"] == ["S256"]
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public = jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key(), as_dict=True)
    claims = dict(sub="user", iss=oauth.ISSUER, exp=int(time.time())+600,
                  aud="client", nonce=attempt["nonce"])

    def mock(request):
        if request.method == "GET":
            return httpx.Response(200, json={"keys": [{**public, "kid": "id"}]})
        refresh = b"grant_type=refresh_token" in request.content
        token = jwt.encode(claims, key, algorithm="RS256", headers={"kid": "id"})
        return httpx.Response(200, json=dict(token_type="Bearer", access_token="synthetic",
            refresh_token="replacement" if refresh else "original", expires_in=600,
            id_token=token, scope=oauth.SCOPE))

    with httpx.Client(transport=httpx.MockTransport(mock)) as client:
        saved = oauth.exchange(client, attempt, "code", "client")
        assert saved["sub"] == "user"
        assert oauth.refresh(client, saved)["refresh_token"] == "replacement"
        plan.credentials = oauth.seal(settings, saved)
        url = oauth.begin(settings, plan, "session", "boot")
        assert "client_id=client" in url and "agent_name_hint" not in url
        assert saved["id_token"] not in url
        for field in ("nonce", "iss", "aud"):
            original = claims[field]
            claims[field] = "wrong"
            with pytest.raises(DomainError):
                oauth.exchange(client, attempt, "code", "client")
            claims[field] = original


def test_worker_session_refresh_replay_and_reset(monkeypatch):
    from datetime import datetime, timezone
    from app.services import chat_session, plan_chat

    settings = Settings(database_url="postgresql://db/test", app_secret_key="test-key")
    from contextlib import contextmanager
    import uuid

    plan = SimpleNamespace(provider_id=uuid.uuid4(), consent_at=datetime.now(timezone.utc))
    plan.credentials = oauth.seal(settings, {"expires": 0, "access_token":"old", "refresh_token":"old-refresh"})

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
    assert oauth.unseal(settings, plan.credentials) == {"client_id":"cid", "sub":"s"}
    with pytest.raises(DomainError):
        sessions.persistent(settings, key, "access")


def test_plan_catalog_filters_by_visibility_and_preserves_order(monkeypatch):
    from app.services import gateway, plan_chat
    settings = Settings(database_url="postgresql://localhost/test",
                        gateway_egress_proxy="http://proxy.test:8080")
    def serve(request):
        assert request.url == "https://api.openai.com/v1/models"
        assert request.headers["authorization"] == "Bearer fixture"
        return httpx.Response(200, json={"models": [
            {"slug": "z", "display_name": "Zed", "visibility": "list"},
            {"slug": "hidden", "visibility": "hide"},
            {"slug": "a", "visibility": "list"},
        ]})
    monkeypatch.setattr(gateway, "resolve_egress", lambda *_: None)
    monkeypatch.setattr(gateway, "_http_client", lambda *a, **k: httpx.Client(
        transport=httpx.MockTransport(serve)))
    assert list(plan_chat.discover(settings, "fixture").items()) == [("z", "Zed"), ("a", "a")]


def test_provider_diagnostic_never_echoes_credentials():
    from app.services.gateway import _extract_error_detail
    for value in ("Bearer sensitive", "unknown model key=secret", "debug payload"):
        response = httpx.Response(400, json={"error":{"message":value,"code":"secret"}})
        assert _extract_error_detail(response) in (None, "Unknown Model")


def test_remote_revocation_checks_destination_and_uses_refresh_token(monkeypatch):
    from app.services import plan_chat
    calls = []
    endpoint = oauth.ISSUER + "/api/accounts/oauth/revoke"

    def handler(request):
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


@pytest.mark.parametrize("media", ["", "Text/Event-Stream; charset=UTF-8"])
def test_siwc_media_requires_complete_sse(media):
    from app.services import plan_chat

    headers = {"content-type": media} if media else {}

    def run(data):
        with httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(
                200, headers=headers, content=data.encode()))) as client:
            return plan_chat.request_text(client, "fixture", "example", [
                {"role":"system","content":"test"}, {"role":"user","content":"ping"}], 256)
    complete = ('event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"OK"}]}]}}\n\n')
    assert run(complete) == "OK"
    for data in ("<html>error</html>", 'data: {"type":"response.output_text.delta","delta":"partial"}\n\n'):
        with pytest.raises(DomainError):
            run(data)
    headers["content-type"] = "text/html"
    with pytest.raises(DomainError):
        run(complete)
