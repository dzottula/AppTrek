"""Personal Sign in with ChatGPT. Validate each registration before binding."""
import base64
import hashlib
import json
import re
import secrets
import time
from urllib.parse import urlencode

import httpx
import jwt

from app.core.errors import DomainError
from app.security.crypto import decrypt_secret_any, encrypt_secret, SecretCipherError

ISSUER = "https://auth.openai.com"
RESOURCE = "https://api.openai.com/v1"
TOKEN = ISSUER + "/api/accounts/oauth/token"
SCOPE = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
DYNAMIC = "dynamic_agent_client"


def deny(code="chatgpt_auth", status=409):
    raise DomainError(status_code=status, reason_code=code, message=code)


def enabled(settings):
    if settings.chatgpt_server_origin:
        return bool(settings.session_cookie_secure and settings.app_secret_key and settings.gateway_egress_proxy.strip() and
                    re.fullmatch(r"https://[a-zA-Z0-9.-]+(:[0-9]{1,5})?", settings.chatgpt_server_origin))
    origin = settings.chatgpt_local_origin
    return bool(settings.app_secret_key and settings.gateway_egress_proxy.strip() and
                re.fullmatch(r"http://127[.]0[.]0[.]1:[1-9][0-9]{0,4}", origin) and
                int(origin.rsplit(":", 1)[1]) <= 65535)


def seal(settings, data):
    return encrypt_secret(settings.app_secret_key, json.dumps(data))


def unseal(settings, ciphertext):
    try:
        return json.loads(decrypt_secret_any(settings, ciphertext))
    except (ValueError, SecretCipherError, TypeError):
        deny()


def begin(settings, plan, session_id, boot, *, local_host=None):
    if not enabled(settings):
        deny("chatgpt_disabled", 403)
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
    previous = unseal(settings, plan.credentials) if plan.credentials else {}
    params = dict(
        response_type="code", scope=SCOPE, resource=RESOURCE,
        redirect_uri=("http://127.0.0.1:18089" if local_host else settings.chatgpt_local_origin) + "/chatgpt-callback.html",
        client_id=previous.get("client_id", DYNAMIC),
        ext_agent_host_id="urn:uuid:" + str(local_host or plan.host_id),
        nonce=secrets.token_urlsafe(32), state=secrets.token_urlsafe(32),
        code_challenge_method="S256", code_challenge=challenge,
    )
    if not previous:
        params["agent_name_hint"] = "AppTrek"
    plan.pending = seal(settings, dict(**params, verifier=verifier, session=str(session_id), boot=boot,
                                      expires=time.time() + 300, sub=previous.get("sub")))
    return ISSUER + "/api/accounts/authorize?" + urlencode(params)


def _grant(client, form):
    response = client.post(TOKEN, data=form)
    if response.status_code != 200:
        if form["grant_type"] == "refresh_token" and response.status_code in (400, 401):
            error = response.json()
            if isinstance(error, dict) and error.get("error") == "invalid_grant":
                deny("chatgpt_revoked")
        deny("chatgpt_rate_limited" if response.status_code == 429 else "chatgpt_auth")
    return validate_grant(response.json())


def validate_grant(data):
    if not isinstance(data, dict) or str(data.get("token_type")).lower() != "bearer":
        deny()
    if not all(isinstance(data.get(k), str) and data[k] for k in ("access_token", "refresh_token")):
        deny()
    if type(data.get("expires_in")) is not int or data["expires_in"] <= 0:
        deny()
    return data


def _credentials(grant, client_id, subject, old=None):
    scope = grant.get("scope", (old or {}).get("scope", ""))
    if not isinstance(scope, str) or not {"openid", "offline_access", "resource.invoke", "chatgpt.tokens.use.direct"}.issubset(scope.split()):
        deny("chatgpt_scope")
    return dict(client_id=client_id, sub=subject, scope=scope,
                access_token=grant["access_token"], refresh_token=grant["refresh_token"],
                expires=time.time()+grant["expires_in"],
                earliest_refresh_at=grant.get("earliest_refresh_at"),
                id_token=grant.get("id_token", (old or {}).get("id_token")))


def exchange(client, attempt, code, issued):
    expected = attempt["client_id"]
    client_id = issued or expected
    if (client_id == DYNAMIC or not code or
            (expected != DYNAMIC and expected != client_id)):
        deny()
    try:
        grant = _grant(client, dict(grant_type="authorization_code", client_id=client_id,
                      code=code, code_verifier=attempt["verifier"], resource=RESOURCE,
                      redirect_uri=attempt["redirect_uri"]))
        return verify(client, attempt, grant, client_id)
    except (ValueError, TypeError, KeyError, httpx.HTTPError):
        deny()


def verify(client, attempt, grant, client_id):
    try:
        if not client_id or client_id == DYNAMIC or attempt["client_id"] not in (DYNAMIC, client_id):
            deny()
        validate_grant(grant)
        token = grant["id_token"]
        kid = jwt.get_unverified_header(token)["kid"]
        keys = client.get(ISSUER + "/.well-known/jwks.json").raise_for_status().json()["keys"]
        key, = [k for k in keys if k["kid"] == kid and k["kty"] == "RSA"
                and k.get("use", "sig") == "sig" and k.get("alg", "RS256") == "RS256"]
        claims = jwt.decode(token, jwt.PyJWK.from_dict(key).key, algorithms=["RS256"],
                            audience=client_id, issuer=ISSUER,
                            options={"require": ["sub", "nonce", "exp", "iss", "aud"]})
        if not secrets.compare_digest(claims["nonce"], attempt["nonce"]) or not claims["sub"]:
            deny()
        if "at_hash" in claims:
            digest = hashlib.sha256(grant["access_token"].encode("ascii")).digest()[:16]
            expected_hash = base64.urlsafe_b64encode(digest).decode().rstrip("=")
            if not secrets.compare_digest(claims["at_hash"], expected_hash):
                deny()
        if attempt.get("sub") and claims["sub"] != attempt["sub"]:
            deny("chatgpt_account_changed")
        return _credentials(grant, client_id, claims["sub"])
    except (jwt.PyJWTError, ValueError, TypeError, KeyError, httpx.HTTPError):
        deny()


def refresh(client, old):
    try:
        earliest = old.get("earliest_refresh_at")
        if earliest and float(earliest) > time.time():
            deny("chatgpt_refresh_later")
        data = _grant(client, dict(grant_type="refresh_token", client_id=old["client_id"],
                                  refresh_token=old["refresh_token"], resource=RESOURCE))
        return _credentials(data, old["client_id"], old["sub"], old)
    except (ValueError, TypeError, KeyError, httpx.HTTPError):
        deny()


def revoke(settings, saved):
    from app.services.plan_chat import auth_client
    from urllib.parse import urlsplit
    if not saved.get("refresh_token"):
        return True
    try:
        with auth_client(settings) as client:
            metadata = client.get(ISSUER + "/.well-known/openid-configuration").raise_for_status().json()
            endpoint = metadata["revocation_endpoint"]
            url = urlsplit(endpoint)
            if metadata["issuer"] != ISSUER or url.scheme != "https" or url.netloc != "auth.openai.com":
                return False
            response = client.post(endpoint, data=dict(token=saved["refresh_token"],
                token_type_hint="refresh_token", client_id=saved["client_id"]))
            return response.status_code == 200
    except (DomainError, KeyError, TypeError, ValueError, httpx.HTTPError):
        return False
