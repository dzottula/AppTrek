"""Symmetric encryption for secrets at rest (TOTP seeds, provider keys,
GitHub tokens).

The Fernet key is derived from ``APP_SECRET_KEY`` supplied through the
environment. No key material is stored in the repository. While a key rotation
is in progress ``APP_SECRET_PREVIOUS_KEYS`` lists the former keys, so values
written under them stay readable until ``python -m app.cli.rotate_secret``
re-encrypts them with the current key.
"""

from __future__ import annotations

import base64
import hashlib

from cryptography.fernet import Fernet, InvalidToken

from app.config import Settings


class SecretCipherError(RuntimeError):
    """Raised when the configured secret key is missing or a value cannot be
    decrypted."""


def _build_fernet(secret_key: str) -> Fernet:
    if not secret_key:
        raise SecretCipherError(
            "APP_SECRET_KEY is not configured; refusing to encrypt or decrypt "
            "TOTP secrets"
        )
    key = base64.urlsafe_b64encode(hashlib.sha256(secret_key.encode("utf-8")).digest())
    return Fernet(key)


def encrypt_secret(secret_key: str, plaintext: str) -> str:
    return _build_fernet(secret_key).encrypt(plaintext.encode("utf-8")).decode("ascii")


def decrypt_secret(secret_key: str, token: str) -> str:
    try:
        return _build_fernet(secret_key).decrypt(token.encode("ascii")).decode("utf-8")
    except InvalidToken as exc:  # pragma: no cover - defensive
        raise SecretCipherError("stored secret could not be decrypted") from exc


def split_previous_keys(raw: str | None) -> list[str]:
    """Split the comma-separated ``APP_SECRET_PREVIOUS_KEYS`` value."""

    keys: list[str] = []
    for item in (raw or "").split(","):
        key = item.strip()
        if key and key not in keys:
            keys.append(key)
    return keys


def secret_keys_for_read(settings: Settings) -> list[str]:
    """The current key followed by each previous key, without duplicates.

    The current key keeps its position even when empty, so callers that used
    to hash with an empty key behave exactly as before.
    """

    keys = [settings.app_secret_key]
    for key in split_previous_keys(settings.app_secret_previous_keys):
        if key not in keys:
            keys.append(key)
    return keys


def decrypt_secret_any(settings: Settings, token: str) -> str:
    """Decrypt a stored value with the current key or, failing that, any
    previous key kept for a rotation.

    Raises :class:`SecretCipherError` when no configured key decrypts
    ``token``.
    """

    keys = secret_keys_for_read(settings)
    if not any(keys):
        return decrypt_secret(settings.app_secret_key, token)
    for key in keys:
        try:
            return decrypt_secret(key, token)
        except (SecretCipherError, ValueError):
            continue
    raise SecretCipherError("stored secret could not be decrypted")
