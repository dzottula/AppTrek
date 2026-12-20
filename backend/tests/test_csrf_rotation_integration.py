"""Integration test for closure-13: CSRF of pre-rotation sessions.

A session created before an ``APP_SECRET_KEY`` rotation stores the hash of the
CSRF token derived with the former key, while ``/auth/me`` discloses the token
derived from the current key. Before the fix every mutation of such a session
was rejected with ``403 csrf token invalid``.

These tests require a real PostgreSQL database (``APPTREK_IT=1``).
"""

import pathlib

import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text

from app.config import Settings
from app.main import create_app

BACKEND_DIR = pathlib.Path(__file__).resolve().parents[1]

pytestmark = pytest.mark.integration

OWNER_EMAIL = "owner@example.com"
OWNER_PASSWORD = "correct horse battery staple"
OWNER_HANDLE = "owner"

TRUNCATE = (
    "TRUNCATE TABLE "
    "idempotency_key, job, outbox_event, audit_event, "
    "login_attempt, login_challenge, "
    "totp_backup_code, api_token, session, invitation, "
    "membership, human_account, ai_profile, "
    "task_vote, decision, proposal, message_revision, "
    "message, discussion, instance_settings, "
    "task_event, evidence, approval, review, submission, "
    "run, assignment, spec_revision, task, project_policy, "
    "repository_metadata, model_budget, model_run, "
    "colleague_revision, colleague, model_config, "
    "model_provider, participant, project "
    "RESTART IDENTITY CASCADE"
)


@pytest.fixture(autouse=True)
def _clean_database(postgres_url: str):
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    command.upgrade(config, "head")
    engine = create_engine(postgres_url)
    try:
        with engine.begin() as connection:
            connection.execute(text(TRUNCATE))
    finally:
        engine.dispose()
    yield


@pytest.fixture
def settings(postgres_url: str) -> Settings:
    return Settings(
        database_url=postgres_url,
        app_secret_key="pre-rotation-secret-key",
        session_cookie_secure=False,
        trust_forwarded_for=True,
        argon2_time_cost=2,
        argon2_memory_cost=16384,
        argon2_parallelism=2,
    )


@pytest.fixture
def client(settings: Settings):
    test_app = create_app(settings)
    with TestClient(test_app) as test_client:
        yield test_client


def _bootstrap(client: TestClient) -> dict:
    response = client.post(
        "/api/v1/auth/bootstrap",
        json={
            "handle": OWNER_HANDLE,
            "display_name": "Owner",
            "email": OWNER_EMAIL,
            "password": OWNER_PASSWORD,
        },
    )
    assert response.status_code == 201, response.text
    return response.json()["participant"]


def _login(client: TestClient) -> dict:
    response = client.post(
        "/api/v1/auth/login",
        json={"email": OWNER_EMAIL, "password": OWNER_PASSWORD},
        headers={"X-Forwarded-For": "10.0.0.1"},
    )
    assert response.status_code == 200, response.text
    assert response.json()["totp_required"] is False, response.text
    return response.json()


def _create_project(client: TestClient, csrf: str, slug: str):
    return client.post(
        "/api/v1/projects",
        json={"slug": slug, "name": slug.title()},
        headers={"X-CSRF-Token": csrf},
    )


def test_csrf_token_of_pre_rotation_session_is_accepted(client: TestClient):
    _bootstrap(client)
    login = _login(client)

    # Before the rotation /auth/me discloses exactly the login CSRF token.
    me_before = client.get("/api/v1/auth/me")
    assert me_before.status_code == 200, me_before.text
    csrf_a = me_before.json()["csrf_token"]
    assert csrf_a == login["csrf_token"]

    # A mutation with that token works as usual.
    assert _create_project(client, csrf_a, "alpha").status_code == 201

    # Simulate the production key rotation of 14.12.2026: the session cookie
    # (a random opaque token) is unchanged, only the derived CSRF token moves.
    client.app.state.settings.app_secret_key = "post-rotation-secret-key"

    me_after = client.get("/api/v1/auth/me")
    assert me_after.status_code == 200, me_after.text
    csrf_b = me_after.json()["csrf_token"]
    assert csrf_b != csrf_a

    # The regression: a mutation with the freshly disclosed token must pass.
    created = _create_project(client, csrf_b, "beta")
    assert created.status_code == 201, created.text

    # The token derived with the pre-rotation key still matches the hash
    # stored at login (require_csrf keeps its original acceptance branch),
    # so a tab that has not reloaded keeps working too.
    created_old = _create_project(client, csrf_a, "gamma")
    assert created_old.status_code == 201, created_old.text

    # No weakening elsewhere: missing and garbage headers stay rejected.
    missing = client.post(
        "/api/v1/projects", json={"slug": "delta", "name": "Delta"}
    )
    assert missing.status_code == 403
    assert missing.json()["detail"] == "csrf token missing"

    wrong = client.post(
        "/api/v1/projects",
        json={"slug": "epsilon", "name": "Epsilon"},
        headers={"X-CSRF-Token": "not-the-token"},
    )
    assert wrong.status_code == 403
    assert wrong.json()["detail"] == "csrf token invalid"
