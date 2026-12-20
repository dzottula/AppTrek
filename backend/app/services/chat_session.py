"""Process-local SIWC credentials. Authenticated API/worker channel, no disk cache."""
import base64
import hashlib
import hmac
import json
import secrets
import threading
import time

import httpx
from cryptography.fernet import Fernet, InvalidToken

from app.core.errors import DomainError
from app.services import chat_oauth as oauth

PATH = "/internal/chat-session"
API = "http://api:8000" + PATH


def generation(plan):
    return [str(plan.provider_id), plan.consent_at.timestamp() if plan.consent_at else None]


def _cipher(settings, direction):
    if not settings.app_secret_key:
        oauth.deny("chatgpt_not_connected")
    key = hmac.digest(settings.app_secret_key.encode(), b"apptrek/chat/v1/" + direction, hashlib.sha256)
    return Fernet(base64.urlsafe_b64encode(key))


def _encode(settings, direction, payload):
    return _cipher(settings, direction).encrypt(json.dumps(payload).encode())


def _decode(settings, direction, packet):
    return json.loads(_cipher(settings, direction).decrypt(packet, ttl=45))


class Sessions:
    """One vault per API lifetime. No credentials in SQL, queue or public responses."""

    def __init__(self):
        self.boot = secrets.token_hex(24)
        self._lock = threading.RLock()
        self._entries = {}

    def clear(self):
        with self._lock:
            self._entries.clear()

    def connect(self, key, credentials):
        with self._lock:
            self._entries[key[0]] = (key[1], credentials)

    def disconnect(self, provider_id):
        with self._lock:
            self._entries.pop(str(provider_id), None)

    def connected(self, key):
        with self._lock:
            entry = self._entries.get(key[0])
            return bool(entry and entry[0] == key[1])

    def _lookup(self, settings, key, action):
        from app.services.plan_chat import auth_client
        with self._lock:
            if not self.connected(key):
                oauth.deny("chatgpt_not_connected")
            if action == "check":
                return True
            if action != "access":
                oauth.deny()
            saved = self._entries[key[0]][1]
            if saved["expires"] < time.time() + 60:
                try:
                    with auth_client(settings) as client:
                        saved = oauth.refresh(client, saved)
                except DomainError as exc:
                    if exc.reason_code == "chatgpt_auth":
                        self.disconnect(key[0])
                    raise
                self.connect(key, saved)
            return saved["access_token"]

    def answer(self, settings, packet):
        request = _decode(settings, b"request", packet)
        result = {"nonce": request["nonce"]}
        try:
            result["value"] = self._lookup(settings, request["key"], request["action"])
        except DomainError as exc:
            result["error"] = exc.reason_code
        return _encode(settings, b"reply", result)


def _post(packet):
    # Compose service DNS only. Never route internal traffic through the egress proxy.
    return httpx.post(API, content=packet, timeout=30, trust_env=False, follow_redirects=False)


def lookup(settings, plan, action="check"):
    nonce = secrets.token_hex(24)
    packet = _encode(settings, b"request", {"nonce": nonce, "key": generation(plan), "action": action})
    try:
        response = _post(packet)
        response.raise_for_status()
        result = _decode(settings, b"reply", response.content)
        if not secrets.compare_digest(result["nonce"], nonce):
            oauth.deny("chatgpt_not_connected")
        if "error" in result:
            oauth.deny(result["error"])
        return result["value"]
    except (InvalidToken, httpx.HTTPError, ValueError, KeyError, TypeError):
        oauth.deny("chatgpt_session_unavailable", 503)
