"""Unit tests for system endpoints that do not require a database."""

from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app


def _client() -> TestClient:
    settings = Settings(
        database_url="postgresql+psycopg://apptrek:apptrek@127.0.0.1:1/apptrek"
    )
    return TestClient(create_app(settings))


def test_health_does_not_touch_database() -> None:
    with _client() as client:
        response = client.get("/api/v1/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_version_returns_build_info() -> None:
    with _client() as client:
        response = client.get("/api/v1/version")
    assert response.status_code == 200
    body = response.json()
    assert body["name"] == "AppTrek API"
    assert body["version"]
    assert body["environment"]


def test_ready_returns_503_when_database_is_unreachable() -> None:
    with _client() as client:
        response = client.get("/api/v1/ready")
    assert response.status_code == 503
    assert response.json() == {"status": "not_ready", "database": "unavailable"}


def test_request_id_is_echoed() -> None:
    with _client() as client:
        response = client.get(
            "/api/v1/health", headers={"X-Request-ID": "test-request-id"}
        )
    assert response.status_code == 200
    assert response.headers["X-Request-ID"] == "test-request-id"


def test_request_id_is_generated_when_missing() -> None:
    with _client() as client:
        response = client.get("/api/v1/health")
    assert response.status_code == 200
    assert response.headers.get("X-Request-ID")
