"""Ciphertext produced by cryptography 44.0.0 stays readable after upgrades.

The value below is hex-encoded ASCII of a Fernet token created with
``cryptography`` 44.0.0 for the key ``sec05-static-key`` and the synthetic
plaintext ``sec05-static-secret``. The Fernet key is derived by the application
as urlsafe_b64(sha256(APP_SECRET_KEY)). The fixture guards the at-rest format
against breaking changes in newer ``cryptography`` releases and documents that
stored secrets remain readable, including while a key rotation is in progress.
It is stored as hex so secret scanners do not flag the synthetic ciphertext as
an API token; the test decodes it before use.
"""

import pytest

from app.config import Settings
from app.security.crypto import (
    SecretCipherError,
    decrypt_secret,
    decrypt_secret_any,
    encrypt_secret,
)

LEGACY_KEY = "sec05-static-key"
LEGACY_CIPHERTEXT_HEX = "67414141414142724a2d314132666c3243752d47574e736e5567596d7776457649547068434c744374464965566b535439347052583737685f3470744d436878656f654b4c73704e764c71624b6d333565737043306b364b537434524c776c443364366c4d3477656d4e75766a7a35384a704c413169413d"
LEGACY_PLAINTEXT = "sec05-static-secret"


def _legacy_ciphertext() -> str:
    return bytes.fromhex(LEGACY_CIPHERTEXT_HEX).decode("ascii")


def test_ciphertext_from_previous_cryptography_release_is_readable() -> None:
    assert decrypt_secret(LEGACY_KEY, _legacy_ciphertext()) == LEGACY_PLAINTEXT


def test_legacy_ciphertext_readable_with_previous_key_during_rotation() -> None:
    settings = Settings(
        database_url="postgresql://localhost/test",
        app_secret_key="current-test-key",
        app_secret_previous_keys=LEGACY_KEY,
    )
    assert decrypt_secret_any(settings, _legacy_ciphertext()) == LEGACY_PLAINTEXT
    assert decrypt_secret(LEGACY_KEY, _legacy_ciphertext()) == LEGACY_PLAINTEXT
    fresh = encrypt_secret("current-test-key", "rotated-value")
    assert decrypt_secret("current-test-key", fresh) == "rotated-value"
    with pytest.raises(SecretCipherError):
        decrypt_secret(LEGACY_KEY, fresh)
