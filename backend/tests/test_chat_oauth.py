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
    plan = SimpleNamespace(provider_id="test", consent_at=datetime.now(timezone.utc))
    sessions = chat_session.Sessions()
    key = chat_session.generation(plan)
    sessions.connect(key, {"expires": 0, "refresh_token": "old-refresh"})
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
    sessions.clear()
    assert not sessions.connected(key)
