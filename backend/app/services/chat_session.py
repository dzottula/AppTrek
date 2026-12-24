"""Authenticated API/worker channel. Committed credentials live in PostgreSQL."""
import base64
import hashlib
import hmac
import json
import secrets
import time
import uuid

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
    """Refresh under a database lock shared by every API process."""

    def __init__(self, factory):
        self.factory = factory
        self.boot = secrets.token_hex(24)

    def persistent(self, settings, key, action):
        from app.models.gateway import ChatPlan
        from app.services.plan_chat import auth_client
        with self.factory.begin() as db:
            plan = db.get(ChatPlan, uuid.UUID(key[0]), with_for_update=action == "access")
            if not plan or not plan.consent_at or generation(plan) != key or not plan.credentials:
                oauth.deny("chatgpt_not_connected")
            saved = oauth.unseal(settings, plan.credentials)
            if not saved.get("access_token"):
                oauth.deny("chatgpt_not_connected")
            if action == "check":
                return True
            if action != "access":
                oauth.deny()
            if (saved.get("expires") or 0) < time.time() + 60:
                try:
                    with auth_client(settings) as client:
                        saved = oauth.refresh(client, saved)
                except DomainError as exc:
                    if exc.reason_code != "chatgpt_revoked":
                        raise
                    plan.consent_at = None
                    saved = {k: saved[k] for k in ("client_id", "sub", "account_id") if saved.get(k)}
                plan.credentials = oauth.seal(settings, saved)
            if plan.consent_at:
                return saved["access_token"]
        # The invalidation must commit before we return the failure to the worker.
        oauth.deny("chatgpt_not_connected")

    def answer(self, settings, packet):
        request = _decode(settings, b"request", packet)
        result = {"nonce": request["nonce"]}
        try:
            result["value"] = self.persistent(settings, request["key"], request["action"])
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
