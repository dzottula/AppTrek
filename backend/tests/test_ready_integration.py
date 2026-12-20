"""Integration tests that require a real PostgreSQL database."""

import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app


@pytest.mark.integration
def test_ready_reports_ok_against_real_database(postgres_url: str) -> None:
    app = create_app(Settings(database_url=postgres_url))
    with TestClient(app) as client:
        response = client.get("/api/v1/ready")
    assert response.status_code == 200
    assert response.json() == {"status": "ready", "database": "ok"}
