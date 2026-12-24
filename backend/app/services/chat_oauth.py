"""Codex device-code sign-in for a personal ChatGPT plan.

The whole flow runs on the server: AppTrek shows a one-time code and the
provider's verification page address, then polls for the result. No local
helper, loopback callback or browser origin takes part. Tokens are validated
(JWKS signature, issuer, expiry, subject) before they are sealed for storage
and never appear in API responses, logs or audit records.
"""
import json
import re
import secrets
import time
from datetime import datetime, timezone

import httpx
import jwt

from app.core.errors import DomainError
from app.security.crypto import decrypt_secret_any, encrypt_secret, SecretCipherError

ISSUER = "https://auth.openai.com"
# Audience of the access tokens and the base URL recorded for a plan provider.
RESOURCE = "https://api.openai.com/v1"
CHATGPT = "https://chatgpt.com"
USER_AGENT = "AppTrek/0.12"
# Публичный client id Codex; используется по решению владельца для device-auth
CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
DEVICE_PAGE = ISSUER + "/codex/device"
USERCODE = ISSUER + "/api/accounts/deviceauth/usercode"
DEVICE_TOKEN = ISSUER + "/api/accounts/deviceauth/token"
TOKEN = ISSUER + "/oauth/token"
REDIRECT_URI = ISSUER + "/deviceauth/callback"
JWKS = ISSUER + "/.well-known/jwks.json"
AUTH_CLAIM = "https://api.openai.com/auth"
PROFILE_CLAIM = "https://api.openai.com/profile"
_HEADERS = {"User-Agent": USER_AGENT, "Accept": "application/json"}
_HEADER_VALUE = re.compile(r"[\x21-\x7e]{1,128}")
# An account address is display data (shown in the connection status), not a
# credential: it is accepted only in this strict shape and never logged.
_EMAIL = re.compile(r"[^\s\x00-\x1f\x7f@]{1,64}@[^\s\x00-\x1f\x7f@]{1,189}")
LEEWAY = 60


def deny(code="chatgpt_auth", status=409):
    raise DomainError(status_code=status, reason_code=code, message=code)


def enabled(settings):
    return bool(settings.app_secret_key and settings.gateway_egress_proxy.strip())


def seal(settings, data):
    return encrypt_secret(settings.app_secret_key, json.dumps(data))


def unseal(settings, ciphertext):
    try:
        if not isinstance(ciphertext, str) or not ciphertext:
            deny()
        return json.loads(decrypt_secret_any(settings, ciphertext))
    except (ValueError, SecretCipherError, TypeError):
        deny()


def _json(response):
    try:
        return response.json()
    except ValueError:
        return None


def _epoch(value):
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        deny("chatgpt_malformed")
    if not isinstance(value, str):
        return float(value)
    try:
        moment = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError:
        deny("chatgpt_malformed")
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return moment.timestamp()


def _device_code(data):
    if not isinstance(data, dict):
        deny("chatgpt_malformed")
    device_auth_id, user_code = data.get("device_auth_id"), data.get("user_code")
    if not all(isinstance(v, str) and v and len(v) <= 256 and v == v.strip() and v.isprintable()
               for v in (device_auth_id, user_code)):
        deny("chatgpt_malformed")
    try:
        interval, expires_at = int(data.get("interval", 5)), _epoch(data["expires_at"])
    except (TypeError, ValueError, KeyError, OverflowError):
        deny("chatgpt_malformed")
    return dict(device_auth_id=device_auth_id, user_code=user_code,
                interval=min(max(interval, 1), 60), expires_at=expires_at)


def device_request(client, *, pause=None):
    """Ask the provider for a one-time code; transient failures are retried."""
    pause = time.sleep if pause is None else pause
    status = None
    for attempt in range(3):
        if attempt:
            pause(2 * attempt)
        try:
            response = client.post(USERCODE, json={"client_id": CLIENT_ID}, headers=_HEADERS)
        except httpx.HTTPError:
            status = None
            continue
        status = response.status_code
        if status == 200:
            return _device_code(_json(response))
        if status != 429 and status < 500:
            break
    deny("chatgpt_rate_limited" if status == 429 else "chatgpt_auth")


def device_poll(client, device_auth_id, user_code):
    """One provider poll: ``(state, approval)``.

    ``approval`` is set only for ``approved``. ``error`` marks a transient
    failure (network, 5xx, unexpected payload) that the caller may retry a
    bounded number of times.
    """
    try:
        response = client.post(DEVICE_TOKEN, json={"device_auth_id": device_auth_id, "user_code": user_code},
                               headers=_HEADERS)
    except httpx.HTTPError:
        return "error", None
    if response.status_code == 200:
        data = _json(response)
        if (isinstance(data, dict) and all(isinstance(data.get(k), str) and data[k]
                                           for k in ("authorization_code", "code_verifier"))):
            return "approved", {k: data[k] for k in ("authorization_code", "code_verifier")}
        return "error", None
    if response.status_code in (403, 404):
        return "pending", None
    if response.status_code == 429:
        return "slow_down", None
    if response.status_code == 400:
        data = _json(response)
        error = data.get("error") if isinstance(data, dict) else None
        if error in ("access_denied", "expired_token"):
            return "denied" if error == "access_denied" else "expired", None
    return "error", None


def validate_grant(data):
    if not isinstance(data, dict) or str(data.get("token_type")).lower() != "bearer":
        deny()
    if not all(isinstance(data.get(k), str) and data[k] for k in ("access_token", "refresh_token")):
        deny()
    return data


def _token_grant(client, form):
    try:
        response = client.post(TOKEN, data=form, headers=_HEADERS)
    except httpx.HTTPError:
        deny()
    if response.status_code != 200:
        if form["grant_type"] == "refresh_token" and response.status_code in (400, 401):
            error = _json(response)
            if isinstance(error, dict) and error.get("error") == "invalid_grant":
                deny("chatgpt_revoked")
        deny("chatgpt_rate_limited" if response.status_code == 429 else "chatgpt_auth")
    return validate_grant(_json(response))


def _claims(token, keys, audience):
    """Decode a provider JWT: RS256 only, pinned issuer, expiry and subject."""
    try:
        if not isinstance(token, str):
            raise TypeError
        kid = jwt.get_unverified_header(token)["kid"]
        key, = [k for k in keys if isinstance(k, dict) and k.get("kid") == kid and k.get("kty") == "RSA"
                and k.get("use", "sig") == "sig" and k.get("alg", "RS256") == "RS256"]
        # Only the provider's access token may omit its resource audience.
        # An ID token must always identify this client.
        if audience == RESOURCE and "aud" not in jwt.decode(token, options={"verify_signature": False}):
            audience = None
        claims = jwt.decode(token, jwt.PyJWK.from_dict(key).key, algorithms=["RS256"], issuer=ISSUER,
                            audience=audience, leeway=LEEWAY,
                            options={"require": ["sub", "exp", "iss"] + (["aud"] if audience else [])})
        if not isinstance(claims["sub"], str) or not claims["sub"]:
            deny()
        return claims
    except (jwt.PyJWTError, ValueError, TypeError, KeyError, IndexError, AttributeError, httpx.HTTPError):
        deny()


def _email(*claim_sets) -> str | None:
    """The account e-mail from verified claims, or ``None`` when absent or malformed."""

    for claims in claim_sets:
        if not isinstance(claims, dict):
            continue
        profile = claims.get(PROFILE_CLAIM)
        for value in (claims.get("email"), profile.get("email") if isinstance(profile, dict) else None):
            if isinstance(value, str) and _EMAIL.fullmatch(value):
                return value
    return None


def _credentials(client, grant):
    """Stored credentials for a token response, or ``chatgpt_auth``."""
    try:
        keys = client.get(JWKS, headers=_HEADERS).raise_for_status().json()["keys"]
        access = _claims(grant["access_token"], keys, RESOURCE)
        id_token = grant.get("id_token")
        identity = None
        if id_token:
            identity = _claims(id_token, keys, CLIENT_ID)
            if not secrets.compare_digest(str(identity["sub"]).encode(), str(access["sub"]).encode()):
                deny("chatgpt_account_changed")
        auth = access.get(AUTH_CLAIM)
        account = auth.get("chatgpt_account_id") if isinstance(auth, dict) else None
        if not isinstance(account, str) or not _HEADER_VALUE.fullmatch(account):
            deny("chatgpt_auth")
        plan_type, scope = auth.get("chatgpt_plan_type"), grant.get("scope")
        return dict(client_id=CLIENT_ID, sub=access["sub"], account_id=account,
                    plan_type=plan_type if isinstance(plan_type, str) and plan_type else None,
                    email=_email(identity, access),
                    scope=scope if isinstance(scope, str) else "",
                    access_token=grant["access_token"], refresh_token=grant["refresh_token"],
                    id_token=id_token if isinstance(id_token, str) and id_token else None,
                    expires=int(access["exp"]), earliest_refresh_at=grant.get("earliest_refresh_at"))
    except httpx.HTTPError:
        deny()
    except (ValueError, TypeError, KeyError, IndexError, AttributeError):
        deny("chatgpt_malformed")


def device_exchange(client, approval):
    """Trade a device approval for a validated token pair (RFC 8628 §3.4-3.5)."""
    grant = _token_grant(client, dict(grant_type="authorization_code", code=approval["authorization_code"],
        code_verifier=approval["code_verifier"], redirect_uri=REDIRECT_URI, client_id=CLIENT_ID))
    return _credentials(client, grant)


def refresh(client, old):
    """Rotate the token pair; the subject and account stay those of ``old``."""
    try:
        earliest = old.get("earliest_refresh_at")
        if earliest and float(earliest) > time.time():
            deny("chatgpt_refresh_later")
        grant = _token_grant(client, dict(grant_type="refresh_token", refresh_token=old["refresh_token"],
                                          client_id=CLIENT_ID))
        saved = _credentials(client, grant)
        if saved["sub"] != old.get("sub"):
            deny("chatgpt_account_changed")
        # The account stays that of ``old``; a grant without a fresh value
        # (no id_token on refresh) keeps the e-mail and plan type already known.
        return {**old, "access_token": saved["access_token"], "refresh_token": saved["refresh_token"],
                "expires": saved["expires"], "id_token": saved["id_token"] or old.get("id_token"),
                "plan_type": saved.get("plan_type") or old.get("plan_type"),
                "email": saved.get("email") or old.get("email")}
    except (ValueError, TypeError, KeyError):
        deny()


def revoke(settings, saved):
    from app.services.plan_chat import auth_client
    from urllib.parse import urlsplit
    if not saved.get("refresh_token"):
        return True
    try:
        with auth_client(settings) as client:
            metadata = client.get(ISSUER + "/.well-known/openid-configuration", headers=_HEADERS).raise_for_status().json()
            endpoint = metadata["revocation_endpoint"]
            url = urlsplit(endpoint)
            if metadata["issuer"] != ISSUER or url.scheme != "https" or url.netloc != "auth.openai.com":
                return False
            response = client.post(endpoint, data=dict(token=saved["refresh_token"],
                token_type_hint="refresh_token", client_id=saved["client_id"]), headers=_HEADERS)
            return response.status_code == 200
    except (DomainError, KeyError, TypeError, ValueError, AttributeError, httpx.HTTPError):
        return False


def codex_headers(token):
    """Headers for chatgpt.com Codex endpoints; account and residency come from the token."""
    try:
        claims = jwt.decode(token, options={"verify_signature": False, "verify_exp": True, "require": ["exp"]},
                            leeway=LEEWAY)
    except (jwt.PyJWTError, ValueError, TypeError):
        deny("chatgpt_auth")
    auth = claims.get(AUTH_CLAIM)
    account = auth.get("chatgpt_account_id") if isinstance(auth, dict) else None
    if not isinstance(account, str) or not _HEADER_VALUE.fullmatch(account):
        deny("chatgpt_auth")
    headers = {"Authorization": "Bearer " + token, "User-Agent": USER_AGENT, "ChatGPT-Account-ID": account}
    residency = auth.get("chatgpt_data_residency") or auth.get("chatgpt_compute_residency")
    if isinstance(residency, str) and _HEADER_VALUE.fullmatch(residency):
        headers["x-openai-internal-codex-residency"] = residency
    return headers
