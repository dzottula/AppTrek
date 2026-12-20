"""Time-based one-time passwords (RFC 6238) and backup codes.

Implemented with the standard library to avoid pulling in an external service
or a separate TOTP dependency. Codes use HMAC-SHA1, 6 digits and a 30 second
step, which is the interoperable default for authenticator applications.
"""

import base64
import hashlib
import hmac
import secrets
import struct
from urllib.parse import quote, urlencode

DIGITS = 6
PERIOD_SECONDS = 30
SECRET_BYTES = 20
BACKUP_CODE_BYTES = 5
# Accept the previous and next step to tolerate small clock skew.
VERIFY_WINDOW = 1


def generate_secret() -> str:
    return base64.b32encode(secrets.token_bytes(SECRET_BYTES)).decode("ascii")


def _hotp(secret_b32: str, counter: int) -> str:
    key = base64.b32decode(secret_b32.upper(), casefold=True)
    msg = struct.pack(">Q", counter)
    digest = hmac.new(key, msg, hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    truncated = struct.unpack(">I", digest[offset : offset + 4])[0] & 0x7FFFFFFF
    return str(truncated % (10**DIGITS)).zfill(DIGITS)


def code_for_counter(secret_b32: str, counter: int) -> str:
    return _hotp(secret_b32, counter)


def current_counter(timestamp: float) -> int:
    return int(timestamp // PERIOD_SECONDS)


def verify_code(secret_b32: str, code: str, timestamp: float) -> bool:
    code = (code or "").strip()
    if not code.isdigit() or len(code) != DIGITS:
        return False
    counter = current_counter(timestamp)
    for step in range(-VERIFY_WINDOW, VERIFY_WINDOW + 1):
        if hmac.compare_digest(_hotp(secret_b32, counter + step), code):
            return True
    return False


def provisioning_uri(*, secret_b32: str, account_name: str, issuer: str) -> str:
    label = quote(f"{issuer}:{account_name}")
    params = urlencode(
        {
            "secret": secret_b32,
            "issuer": issuer,
            "algorithm": "SHA1",
            "digits": DIGITS,
            "period": PERIOD_SECONDS,
        }
    )
    return f"otpauth://totp/{label}?{params}"


def generate_backup_codes(count: int) -> list[str]:
    """Return human-friendly single-use backup codes.

    Each code has 40 bits of entropy and is formatted as two groups of five
    lowercase base32 characters.
    """

    codes: list[str] = []
    for _ in range(count):
        raw = base64.b32encode(secrets.token_bytes(BACKUP_CODE_BYTES)).decode("ascii")
        raw = raw.rstrip("=").lower()
        codes.append(f"{raw[:5]}-{raw[5:10]}")
    return codes


def hash_backup_code(code: str) -> str:
    normalized = (code or "").strip().lower().replace("-", "").replace(" ", "")
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()
