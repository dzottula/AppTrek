"""Opaque token generation and hashing.

Raw session and API tokens are never stored: only their SHA-256 digest is kept
in the database. Tokens are generated from the OS CSPRNG and carry at least 256
bits of entropy.
"""

import hashlib
import hmac
import secrets

from app.config import Settings
from app.security.crypto import secret_keys_for_read

TOKEN_ENTROPY_BYTES = 32


def generate_token(prefix: str = "") -> str:
    """Return a URL-safe opaque token with >=32 bytes of entropy."""

    return f"{prefix}{secrets.token_urlsafe(TOKEN_ENTROPY_BYTES)}"


def hash_token(raw_token: str) -> str:
    """Return the hex-encoded SHA-256 digest of a raw token."""

    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


SCOPED_TOKEN_PEPPER = "apptrek-token-v1"


def hash_scoped_token(raw_token: str, secret: str) -> str:
    """Return a pepper-salted digest for harness project tokens.

    The installation secret is mixed in before hashing, so a database leak
    alone does not let an attacker test candidate tokens offline. The digest is
    deterministic (same secret + token) so it can be looked up by equality.
    """

    material = f"{SCOPED_TOKEN_PEPPER}:{secret}:{raw_token}"
    return hashlib.sha256(material.encode("utf-8")).hexdigest()


def scoped_token_hashes(raw_token: str, settings: Settings) -> list[str]:
    """Every digest ``raw_token`` may be stored under.

    Legacy tokens are a plain SHA-256 digest; scoped tokens are peppered with
    the installation secret, so while a key rotation is in progress the
    digests for each previous key are looked up as well.
    """

    hashes = [hash_token(raw_token)]
    seen: set[str] = set()
    for key in secret_keys_for_read(settings):
        if key in seen:
            continue
        seen.add(key)
        hashes.append(hash_scoped_token(raw_token, key))
    return hashes


def constant_time_equal(left: str, right: str) -> bool:
    return secrets.compare_digest(left, right)


def csrf_token_for(secret_key: str, raw_session_token: str) -> str:
    """Derive the CSRF token bound to a session.

    The token is a deterministic HMAC of the raw session token, so the server
    can disclose the same active token from ``/auth/me`` without storing the
    plaintext value in the database.
    """

    return hmac.new(
        secret_key.encode("utf-8"),
        raw_session_token.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
