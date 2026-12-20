"""Configuration defaults that document the chosen security parameters."""

from app.config import Settings


def test_argon2id_defaults_follow_rfc_9106_second_option() -> None:
    settings = Settings()
    assert settings.argon2_time_cost == 3
    assert settings.argon2_memory_cost == 65536
    assert settings.argon2_parallelism == 4


def test_cookie_is_not_secure_by_default_behind_http() -> None:
    settings = Settings()
    assert settings.session_cookie_secure is False
    assert settings.session_cookie_name == "at_session"
