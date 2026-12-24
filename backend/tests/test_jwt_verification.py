"""Negative checks for ID-token verification in the device-code flow.

Covers the verification properties that must hold after a PyJWT upgrade:
valid signature required, only the pinned algorithm accepted, issuer and
audience checked, expired tokens rejected. No network is used; the JWKS and
token endpoints are mocked.
"""

import time

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa

from app.core.errors import DomainError
from app.services import chat_oauth as oauth

APPROVAL = {"authorization_code": "code", "code_verifier": "verifier"}


def _rsa_pair():
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key(), as_dict=True)
    return key, jwk


@pytest.mark.parametrize(
    "variant",
    ["valid", "wrong_signature", "algorithm_confusion", "wrong_issuer", "wrong_audience", "missing_audience", "wrong_subject", "expired"],
)
def test_exchange_rejects_invalid_id_token(variant: str) -> None:
    key, public = _rsa_pair()
    other_key, _ = _rsa_pair()
    access = jwt.encode(
        {**dict(sub="user", iss=oauth.ISSUER, exp=int(time.time()) + 600, aud=[oauth.RESOURCE]),
         oauth.AUTH_CLAIM: {"chatgpt_account_id": "account"}},
        key, algorithm="RS256", headers={"kid": "id"})
    claims = dict(sub="user", iss=oauth.ISSUER, exp=int(time.time()) + 600,
                  aud=oauth.CLIENT_ID)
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
    elif variant == "missing_audience":
        del claims["aud"]
    elif variant == "wrong_subject":
        claims["sub"] = "another-user"
    elif variant == "expired":
        claims["exp"] = int(time.time()) - 3600

    def mock(request: httpx.Request) -> httpx.Response:
        if request.method == "GET":
            return httpx.Response(200, json={"keys": [{**public, "kid": "id"}]})
        token = jwt.encode(claims, sign_key, algorithm=algorithm, headers={"kid": "id"})
        return httpx.Response(200, json=dict(
            token_type="Bearer", access_token=access, refresh_token="synthetic-refresh",
            expires_in=600, id_token=token))

    with httpx.Client(transport=httpx.MockTransport(mock)) as client:
        if variant == "valid":
            saved = oauth.device_exchange(client, APPROVAL)
            assert saved["sub"] == "user" and saved["id_token"] == jwt.encode(
                claims, key, algorithm="RS256", headers={"kid": "id"})
        else:
            with pytest.raises(DomainError):
                oauth.device_exchange(client, APPROVAL)
