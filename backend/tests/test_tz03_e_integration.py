"""Integration tests for ТЗ-03 package E: setup token, handles, password.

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


@pytest.fixture(autouse=True)
def _clean_database(postgres_url: str):
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    command.upgrade(config, "head")
    engine = create_engine(postgres_url)
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "TRUNCATE TABLE "
                    "audit_event, login_attempt, login_challenge, "
                    "totp_backup_code, api_token, session, invitation, "
                    "membership, human_account, ai_profile, model_budget, "
                    "model_run, colleague_revision, colleague, "
                    "model_config, model_provider, participant, project "
                    "RESTART IDENTITY CASCADE"
                )
            )
    finally:
        engine.dispose()
    yield


@pytest.fixture
def settings(postgres_url: str) -> Settings:
    return Settings(
        database_url=postgres_url,
        app_secret_key="unit-test-secret-key-for-totp",
        session_cookie_secure=False,
        trust_forwarded_for=True,
        argon2_time_cost=2,
        argon2_memory_cost=16384,
        argon2_parallelism=2,
    )


@pytest.fixture
def client(settings: Settings):
    app = create_app(settings)
    with TestClient(app) as test_client:
        yield test_client


def _bootstrap(
    client: TestClient,
    *,
    email: str = OWNER_EMAIL,
    password: str = OWNER_PASSWORD,
    handle: str | None = OWNER_HANDLE,
):
    payload = {
        "display_name": "Owner",
        "email": email,
        "password": password,
    }
    if handle is not None:
        payload["handle"] = handle
    return client.post("/api/v1/auth/bootstrap", json=payload)


def _csrf(client: TestClient) -> str:
    response = client.post(
        "/api/v1/auth/login",
        json={"email": OWNER_EMAIL, "password": OWNER_PASSWORD},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["totp_required"] is False
    return body["csrf_token"]


def test_password_requires_at_least_eight_characters(client: TestClient):
    too_short = _bootstrap(client, password="1234567")
    assert too_short.status_code == 422, too_short.text

    accepted = _bootstrap(client, password="12345678")
    assert accepted.status_code == 201, accepted.text


def test_bootstrap_derives_handle_from_email_when_omitted(client: TestClient):
    created = _bootstrap(client, email="alice@example.org", handle=None)
    assert created.status_code == 201, created.text
    assert created.json()["participant"]["handle"] == "alice"


def test_participant_handles_derive_with_suffix_and_keep_manual_values(
    client: TestClient,
):
    assert _bootstrap(client).status_code == 201
    headers = {"X-CSRF-Token": _csrf(client)}

    def create(email: str, handle: str | None = None):
        payload = {
            "display_name": email,
            "email": email,
            "password": "password123",
        }
        if handle is not None:
            payload["handle"] = handle
        return client.post("/api/v1/participants", json=payload, headers=headers)

    first = create("alice@example.org")
    assert first.status_code == 201, first.text
    assert first.json()["participant"]["handle"] == "alice"

    # Same local part, different domain: the derived handle gets a suffix.
    second = create("alice@other.example")
    assert second.status_code == 201, second.text
    assert second.json()["participant"]["handle"] == "alice-2"

    # Invalid characters are replaced with "-".
    plus = create("d.z+test@example.org")
    assert plus.status_code == 201, plus.text
    assert plus.json()["participant"]["handle"] == "d.z-test"

    # An explicit handle is preserved as typed.
    manual = create("manual@example.org", "manual-handle")
    assert manual.status_code == 201, manual.text
    assert manual.json()["participant"]["handle"] == "manual-handle"


def test_invitation_acceptance_derives_handle_when_omitted(client: TestClient):
    assert _bootstrap(client).status_code == 201
    headers = {"X-CSRF-Token": _csrf(client)}

    created = client.post(
        "/api/v1/invitations",
        json={"email": "invited@example.org", "role": "member"},
        headers=headers,
    )
    assert created.status_code == 201, created.text
    invitation = created.json()

    accepted = client.post(
        f"/api/v1/invitations/{invitation['id']}/accept",
        json={
            "email": "invited@example.org",
            "display_name": "Invited",
            "password": "password123",
            "token": invitation["token"],
        },
    )
    assert accepted.status_code == 200, accepted.text
    assert accepted.json()["participant"]["handle"] == "invited"
