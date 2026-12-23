"""Integration tests for Alembic migrations against PostgreSQL."""

import uuid
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.exc import DBAPIError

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


@pytest.mark.integration
def test_model_limits_are_nullable_and_stay_positive(postgres_url: str) -> None:
    command.upgrade(_alembic_config(), "head")
    engine = create_engine(postgres_url)
    owner, provider, declared, unknown = uuid.uuid4(), uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO participant (id, kind, handle, display_name) "
                    "VALUES (:id, 'human', :handle, 'IT limits')"
                ),
                {"id": owner, "handle": f"it-{owner.hex[:12]}"},
            )
            connection.execute(
                text(
                    "INSERT INTO model_provider (id, name, base_url, created_by) "
                    "VALUES (:id, :name, 'https://provider.invalid/v1', :owner)"
                ),
                {"id": provider, "name": f"it-{provider.hex[:12]}", "owner": owner},
            )
            connection.execute(
                text(
                    "INSERT INTO model_config (id, provider_id, model_id, display_name, "
                    "context_window_declared, max_output_tokens) "
                    "VALUES (:id, :provider, 'limits', 'limits', 262144, 4096)"
                ),
                {"id": declared, "provider": provider},
            )
            connection.execute(
                text(
                    "INSERT INTO model_config (id, provider_id, model_id, display_name) "
                    "VALUES (:id, :provider, 'unknown', 'unknown')"
                ),
                {"id": unknown, "provider": provider},
            )
        with engine.connect() as connection:
            rows = connection.execute(
                text(
                    "SELECT model_id, context_window, context_window_declared, "
                    "max_output_tokens FROM model_config "
                    "WHERE provider_id = :provider ORDER BY model_id"
                ),
                {"provider": provider},
            ).all()
            connection.commit()
            # Neither limit may be zero or negative; NULL (unknown) is allowed.
            for statement in (
                "UPDATE model_config SET context_window_declared = 0 WHERE provider_id = :provider",
                "UPDATE model_config SET context_window_declared = -1 WHERE provider_id = :provider",
                "UPDATE model_config SET max_output_tokens = 0 WHERE provider_id = :provider",
                "UPDATE model_config SET max_output_tokens = -5 WHERE provider_id = :provider",
            ):
                with pytest.raises(DBAPIError):
                    with connection.begin():
                        connection.execute(text(statement), {"provider": provider})
            checks = {
                check["name"]
                for check in inspect(engine).get_check_constraints("model_config")
            }
        assert rows == [("limits", 8192, 262144, 4096), ("unknown", 8192, None, None)]
        assert {
            "ck_model_config_context_declared_positive",
            "ck_model_config_max_output_positive",
        } <= checks
        with engine.begin() as connection:
            connection.execute(
                text("DELETE FROM model_provider WHERE id = :id"), {"id": provider}
            )
            connection.execute(
                text("DELETE FROM participant WHERE id = :id"), {"id": owner}
            )
    finally:
        engine.dispose()
