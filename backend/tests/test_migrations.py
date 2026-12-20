"""Integration tests for Alembic migrations against PostgreSQL."""

import uuid
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, inspect, text

BACKEND_DIR = Path(__file__).resolve().parents[1]


def _alembic_config() -> Config:
    return Config(str(BACKEND_DIR / "alembic.ini"))


@pytest.mark.integration
def test_migration_creates_placeholder_tables(postgres_url: str) -> None:
    command.upgrade(_alembic_config(), "head")
    engine = create_engine(postgres_url)
    try:
        tables = set(inspect(engine).get_table_names())
    finally:
        engine.dispose()
    assert {"participant", "project"} <= tables


@pytest.mark.integration
def test_repeated_migration_preserves_data(postgres_url: str) -> None:
    config = _alembic_config()
    command.upgrade(config, "head")

    engine = create_engine(postgres_url)
    handle = f"it-{uuid.uuid4().hex[:12]}"
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO participant (id, kind, handle, display_name) "
                    "VALUES (gen_random_uuid(), 'human', :handle, 'IT marker')"
                ),
                {"handle": handle},
            )

        command.upgrade(config, "head")

        with engine.connect() as connection:
            count = connection.execute(
                text("SELECT count(*) FROM participant WHERE handle = :handle"),
                {"handle": handle},
            ).scalar_one()
    finally:
        engine.dispose()

    assert count == 1
