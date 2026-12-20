"""Shared pytest fixtures.

The default DATABASE_URL points at a local PostgreSQL instance only so that the
application can be imported; tests that need a reachable database use the
``postgres_url`` fixture and are marked ``integration``. SQLite is never used.
"""

import os

import pytest

os.environ.setdefault(
    "DATABASE_URL",
    "postgresql+psycopg://apptrek:apptrek@127.0.0.1:5432/apptrek",
)
# Used to encrypt TOTP seeds at rest in tests; not a production secret.
os.environ.setdefault("APP_SECRET_KEY", "test-only-secret-key")

from sqlalchemy import create_engine, text  # noqa: E402


def _require_postgres_url() -> str:
    url = os.environ["DATABASE_URL"]
    if url.startswith("sqlite"):
        raise RuntimeError("SQLite is not allowed in integration tests")
    required = os.environ.get("APPTREK_IT") == "1"
    try:
        engine = create_engine(url, connect_args={"connect_timeout": 3})
        with engine.connect() as connection:
            connection.execute(text("SELECT 1"))
        engine.dispose()
    except Exception as exc:  # noqa: BLE001 - convert any driver failure to a skip
        if required:
            raise
        pytest.skip(f"PostgreSQL test database not available: {type(exc).__name__}")
    return url


@pytest.fixture
def postgres_url() -> str:
    return _require_postgres_url()
