"""Unit tests for automatic handle derivation (ТЗ-03 package E)."""

import pytest

from app.services.participants import derive_handle


@pytest.mark.parametrize(
    ("email", "expected"),
    [
        ("alice@example.org", "alice"),
        ("d.z+test@example.org", "d.z-test"),
        ("Alice.X@example.org", "alice.x"),
        ("a@example.org", "auser"),
        ("ab@example.org", "abuser"),
        ("!!!@example.org", "user"),
        ("user_with-allowed-characters@example.org", "user_with-allowed-characters"),
    ],
)
def test_derive_handle_from_email(email: str, expected: str) -> None:
    assert derive_handle(email) == expected


def test_derive_handle_is_capped_at_32_characters() -> None:
    local = "a" * 40
    assert len(derive_handle(f"{local}@example.org")) == 32
