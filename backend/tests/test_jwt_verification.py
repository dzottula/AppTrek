"""Negative checks for ID-token verification in the personal OAuth flow.

Covers the verification properties that must hold after a PyJWT upgrade:
valid signature required, only the pinned algorithm accepted, issuer and
audience checked, expired tokens rejected. No network is used; the JWKS and
token endpoints are mocked.
"""

import time
from types import SimpleNamespace

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa

from app.config import Settings
from app.core.errors import DomainError
from app.services import chat_oauth as oauth


def _rsa_pair():
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key(), as_dict=True)
    return key, jwk


@pytest.mark.parametrize(
    "variant",
    ["wrong_signature", "algorithm_confusion", "wrong_issuer", "wrong_audience", "expired"],
)
def test_exchange_rejects_invalid_id_token(variant: str) -> None:
    settings = Settings(
        database_url="postgresql://localhost/test",
        app_secret_key="test-key",
        gateway_egress_proxy="http://192.0.2.10:8080",
        chatgpt_local_origin="http://127.0.0.1:5173",
    )
    plan = SimpleNamespace(host_id="test", credentials=None)
    oauth.begin(settings, plan, "session", "boot")
    attempt = oauth.unseal(settings, plan.pending)

    key, public = _rsa_pair()
    other_key, _ = _rsa_pair()
    claims = dict(sub="user", iss=oauth.ISSUER, exp=int(time.time()) + 600,
                  aud="client", nonce=attempt["nonce"])
    sign_key: object = key
    algorithm = "RS256"
    if variant == "wrong_signature":
        sign_key = other_key
    elif variant == "algorithm_confusion":
        sign_key, algorithm = "synthetic-hs256-secret-key-for-tests-0123456789", "HS256"
    elif variant == "wrong_issuer":
        claims["iss"] = "https://issuer.invalid"
    elif variant == "wrong_audience":
        claims["aud"] = "other-client"
    elif variant == "expired":
        claims["exp"] = int(time.time()) - 30

    def mock(request: httpx.Request) -> httpx.Response:
        if request.method == "GET":
            return httpx.Response(200, json={"keys": [{**public, "kid": "id"}]})
        token = jwt.encode(claims, sign_key, algorithm=algorithm, headers={"kid": "id"})
        return httpx.Response(200, json=dict(
            token_type="Bearer", access_token="synthetic", refresh_token="synthetic-refresh",
            expires_in=600, id_token=token, scope=oauth.SCOPE))

    with httpx.Client(transport=httpx.MockTransport(mock)) as client:
        with pytest.raises(DomainError):
            oauth.exchange(client, attempt, "code", "client")
