"""Password hashing with Argon2id.

Parameters are provided by configuration; the library generates a random salt
per hash and embeds it into the encoded value. Verification is delegated to the
library (constant-time comparison of the derived key).
"""

from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerifyMismatchError


class PasswordService:
    """Thin wrapper around :class:`argon2.PasswordHasher` using Argon2id."""

    def __init__(
        self,
        *,
        time_cost: int,
        memory_cost: int,
        parallelism: int,
        hash_len: int = 32,
        salt_len: int = 16,
    ) -> None:
        self._hasher = PasswordHasher(
            time_cost=time_cost,
            memory_cost=memory_cost,
            parallelism=parallelism,
            hash_len=hash_len,
            salt_len=salt_len,
        )

    def hash(self, password: str) -> str:
        return self._hasher.hash(password)

    def verify(self, password_hash: str, password: str) -> bool:
        try:
            return self._hasher.verify(password_hash, password)
        except (VerifyMismatchError, InvalidHashError):
            return False

    def needs_rehash(self, password_hash: str) -> bool:
        try:
            return self._hasher.check_needs_rehash(password_hash)
        except InvalidHashError:
            return True


def build_password_hasher(
    *,
    time_cost: int,
    memory_cost: int,
    parallelism: int,
) -> PasswordService:
    return PasswordService(
        time_cost=time_cost,
        memory_cost=memory_cost,
        parallelism=parallelism,
    )
