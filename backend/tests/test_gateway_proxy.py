"""GATEWAY_EGRESS_PROXY: optional HTTP proxy for Model Gateway egress.

Pure unit/loopback tests: a local ``ThreadingHTTPServer`` doubles as the
egress proxy, so no database and no real network are required. The allowlist
and ``PinnedTransport`` semantics must stay untouched — with an empty
``GATEWAY_EGRESS_PROXY`` the gateway keeps connecting to the pinned address.
"""

import json
import os
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import jwt
import pytest

from app.config import Settings
from app.core.errors import DomainError
from app.models.gateway import ModelProvider
from app.services.gateway import (
    EgressTarget,
    PinnedTransport,
    _http_client,
    parse_egress_proxy,
)
from app.services.gateway import test_connection as gateway_test_connection

PONG_BODY = {"choices": [{"message": {"role": "assistant", "content": "pong"}}]}
MODELS_BODY = {"data": [{"id": "test-model"}]}


class _RecordingHandler(BaseHTTPRequestHandler):
    """Answers 200 with a minimal payload and records the request-line (for a
    proxy this is the absolute-form target URL)."""

    def do_CONNECT(self) -> None:
        self.server.requests.append(self.path)
        self.send_error(502)

    def _reply(self, body: dict) -> None:  # noqa: N802 - http.server naming
        payload = json.dumps(body).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self) -> None:  # noqa: N802 - http.server naming
        self.server.requests.append(self.path)
        self._reply(MODELS_BODY)

    def do_POST(self) -> None:  # noqa: N802 - http.server naming
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)
        self.server.requests.append(self.path)
        self._reply(PONG_BODY)

    def log_message(self, *args: object) -> None:  # keep pytest output clean
        pass


@pytest.fixture
def proxy_double():
    server = ThreadingHTTPServer(("127.0.0.1", 0), _RecordingHandler)
    server.requests = []
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


@pytest.fixture
def stub_origin():
    """A second local server the provider would normally talk to directly."""

    server = ThreadingHTTPServer(("127.0.0.1", 0), _RecordingHandler)
    server.requests = []
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


@pytest.fixture
def no_dns(monkeypatch):
    """Spy on socket.getaddrinfo; returns the list of requested hosts."""

    calls: list[str] = []
    real = socket.getaddrinfo

    def spy(host, *args: object, **kwargs: object):
        calls.append(host)
        return real(host, *args, **kwargs)

    monkeypatch.setattr(socket, "getaddrinfo", spy)
    return calls


def _settings(**overrides: str) -> Settings:
    return Settings(
        database_url=os.environ["DATABASE_URL"],
        app_secret_key="unit-test-secret-key-for-gateway",
        **overrides,
    )


def _provider(base_url: str) -> ModelProvider:
    return ModelProvider(
        kind="openai_compatible",
        base_url=base_url,
        timeout_seconds=5,
        api_key_encrypted=None,
    )


# --- parse_egress_proxy -----------------------------------------------------


@pytest.mark.parametrize("raw", ["", "   ", "\t"])
def test_parse_egress_proxy_empty_is_none(raw: str) -> None:
    assert parse_egress_proxy(raw) is None


def test_parse_egress_proxy_normalizes_url() -> None:
    assert parse_egress_proxy("http://172.18.0.1:1081") == (
        "http://172.18.0.1:1081"
    )
    assert parse_egress_proxy(" HTTP://Proxy.Local:8080/ ") == (
        "http://proxy.local:8080"
    )


@pytest.mark.parametrize(
    "raw",
    [
        "socks5://172.18.0.1:1080",
        "172.18.0.1:1081",
        "http://user@172.18.0.1:1081",
        "http://172.18.0.1:99999",
        "http://172.18.0.1:notaport",
    ],
)
def test_parse_egress_proxy_rejects_garbage(raw: str) -> None:
    with pytest.raises(DomainError) as exc:
        parse_egress_proxy(raw)
    assert exc.value.status_code == 422
    assert exc.value.reason_code == "invalid_egress_proxy"
    assert [reason["reason_code"] for reason in exc.value.reasons] == [
        "invalid_egress_proxy"
    ]
    assert [reason["check"] for reason in exc.value.reasons] == ["egress"]
    assert [reason["decision"] for reason in exc.value.reasons] == ["deny"]
    # The value is not a secret, but it must not be echoed either.
    assert raw not in str(exc.value)
    assert raw not in json.dumps(exc.value.reasons)


# --- _http_client transport selection ---------------------------------------


def _target() -> EgressTarget:
    return EgressTarget(
        scheme="http",
        host="provider.invalid",
        port=80,
        address="192.0.2.1",
        base_url="http://provider.invalid",
    )


def test_http_client_without_proxy_pins_address() -> None:
    with _http_client(_target(), timeout=5.0, transport=None) as client:
        assert isinstance(client._transport, PinnedTransport)  # noqa: SLF001


def test_http_client_with_proxy_does_not_pin() -> None:
    with _http_client(
        _target(), timeout=5.0, transport=None, proxy_url="http://127.0.0.1:1081"
    ) as client:
        assert not isinstance(client._transport, PinnedTransport)  # noqa: SLF001


def test_http_client_prefers_test_double_over_proxy() -> None:
    transport = httpx.MockTransport(lambda request: httpx.Response(200))
    with _http_client(
        _target(),
        timeout=5.0,
        transport=transport,
        proxy_url="http://127.0.0.1:1081",
    ) as client:
        assert client._transport is transport  # noqa: SLF001


# --- real proxy round trip ---------------------------------------------------


def test_client_sends_absolute_form_through_proxy(
    proxy_double, no_dns
) -> None:
    proxy_url = f"http://127.0.0.1:{proxy_double.server_address[1]}"
    with _http_client(
        _target(), timeout=5.0, transport=None, proxy_url=proxy_url
    ) as client:
        response = client.post(
            "http://provider.invalid/v1/chat/completions", json={"model": "m"}
        )
    assert response.status_code == 200
    assert response.json() == PONG_BODY
    assert proxy_double.requests == [
        "http://provider.invalid/v1/chat/completions"
    ]
    assert "provider.invalid" not in no_dns


# --- end-to-end test_connection ----------------------------------------------


def test_test_connection_routes_via_proxy(
    proxy_double, stub_origin, no_dns
) -> None:
    origin_port = stub_origin.server_address[1]
    settings = _settings(
        gateway_egress_proxy=f"http://127.0.0.1:{proxy_double.server_address[1]}",
        gateway_egress_allowlist=f"127.0.0.1:{origin_port}",
    )
    provider = _provider(f"http://127.0.0.1:{origin_port}/v1")

    result = gateway_test_connection(None, settings=settings, provider=provider)

    assert result["ok"] is True
    assert result["error_code"] is None
    assert result["models_discovered"] == 1
    assert stub_origin.requests == []
    assert len(proxy_double.requests) == 1
    assert proxy_double.requests[0] == (
        f"http://127.0.0.1:{origin_port}/v1/models"
    )
    assert "127.0.0.1" in no_dns  # proxy endpoint itself was resolved


def test_test_connection_without_proxy_keeps_pinned_transport(
    proxy_double, stub_origin, no_dns
) -> None:
    origin_port = stub_origin.server_address[1]
    settings = _settings(gateway_egress_allowlist=f"127.0.0.1:{origin_port}")
    provider = _provider(f"http://127.0.0.1:{origin_port}/v1")

    result = gateway_test_connection(None, settings=settings, provider=provider)

    assert result["ok"] is True
    assert stub_origin.requests == [
        "/v1/models"
    ]  # direct hit, origin-form; the catalog is read, nothing is generated
    assert proxy_double.requests == []


def test_test_connection_unreachable_proxy_is_soft_failure(
    stub_origin, no_dns
) -> None:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        closed_port = probe.getsockname()[1]
    origin_port = stub_origin.server_address[1]
    settings = _settings(
        gateway_egress_proxy=f"http://127.0.0.1:{closed_port}",
        gateway_egress_allowlist=f"127.0.0.1:{origin_port}",
    )
    provider = _provider(f"http://127.0.0.1:{origin_port}/v1")

    result = gateway_test_connection(None, settings=settings, provider=provider)

    assert result["ok"] is False
    assert result["error_code"] == "connection_failed"
    assert stub_origin.requests == []


def test_personal_chat_uses_proxy_for_auth_and_chatgpt_hosts(proxy_double, monkeypatch):
    from app.services import gateway, plan_chat
    settings = Settings(database_url="postgresql://db/test", gateway_egress_proxy=
                        f"http://127.0.0.1:{proxy_double.server_port}")
    monkeypatch.setattr(gateway, "_resolve_addresses", lambda *_: ["8.8.8.8"])
    with plan_chat.auth_client(settings) as auth, pytest.raises(httpx.ProxyError):
        auth.get(plan_chat.oauth.JWKS)
    target = gateway.resolve_egress(plan_chat.oauth.CHATGPT, settings)
    token = jwt.encode({"sub": "user", "exp": int(time.time()) + 600,
                        plan_chat.oauth.AUTH_CLAIM: {"chatgpt_account_id": "account"}},
                       "synthetic-hs256-secret-key-for-tests-0123456789", algorithm="HS256")
    with _http_client(target, timeout=2, transport=None, proxy_url=plan_chat.proxy(settings)) as client:
        with pytest.raises(httpx.ProxyError):
            plan_chat.request_text(client, token, "example",
                [{"role": "system", "content": "test"}, {"role": "user", "content": "test"}], 10)
    assert proxy_double.requests == ["auth.openai.com:443", "chatgpt.com:443"]
    settings.gateway_egress_proxy = ""
    with pytest.raises(DomainError, match="chatgpt_proxy_required"):
        plan_chat.auth_client(settings)
