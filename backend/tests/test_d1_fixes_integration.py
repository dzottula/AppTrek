"""Integration tests for the stage D1 acceptance fixes in stage D2.

Covers the active CSRF token returned by ``/auth/me``, the participant role in
the project list and the read-only spec-revision history endpoint. Requires a
real PostgreSQL (``APPTREK_IT=1``).
"""

import pathlib
import uuid

import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text

from app.config import Settings
from app.main import create_app
from app.security.tokens import hash_token

BACKEND_DIR = pathlib.Path(__file__).resolve().parents[1]

pytestmark = pytest.mark.integration

OWNER_EMAIL = "owner@example.com"
OWNER_PASSWORD = "correct horse battery staple"
OWNER_HANDLE = "owner"
MEMBER_EMAIL = "member@example.com"
MEMBER_PASSWORD = "another long password"
MEMBER_HANDLE = "member"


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
def app(settings: Settings):
    return create_app(settings)


@pytest.fixture
def engine(postgres_url: str):
    db_engine = create_engine(postgres_url)
    yield db_engine
    db_engine.dispose()


@pytest.fixture
def client(app):
    with TestClient(app) as test_client:
        yield test_client


def _login(client: TestClient, *, email: str, password: str) -> str:
    response = client.post(
        "/api/v1/auth/login", json={"email": email, "password": password}
    )
    assert response.status_code == 200, response.text
    return response.json()["csrf_token"]


def _bootstrap(client: TestClient) -> tuple[str, str]:
    boot = client.post(
        "/api/v1/auth/bootstrap",
        json={
            "handle": OWNER_HANDLE,
            "display_name": "Owner",
            "email": OWNER_EMAIL,
            "password": OWNER_PASSWORD,
        },
    )
    assert boot.status_code == 201, boot.text
    owner_id = boot.json()["participant"]["id"]
    csrf = _login(client, email=OWNER_EMAIL, password=OWNER_PASSWORD)
    return csrf, owner_id


def _create_participant(
    client: TestClient,
    csrf: str,
    *,
    handle: str = MEMBER_HANDLE,
    email: str = MEMBER_EMAIL,
    password: str = MEMBER_PASSWORD,
) -> str:
    response = client.post(
        "/api/v1/participants",
        json={
            "handle": handle,
            "display_name": handle.title(),
            "email": email,
            "password": password,
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["participant"]["id"]


def _create_project(client: TestClient, csrf: str, *, slug: str = "alpha") -> dict:
    response = client.post(
        "/api/v1/projects",
        json={"slug": slug, "name": "Alpha"},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["project"]


def _create_task(client: TestClient, csrf: str, *, project_id: str) -> dict:
    response = client.post(
        f"/api/v1/projects/{project_id}/tasks",
        json={"title": "Task", "risk": "low", "autonomy": "a1", "formality": "l1"},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["task"]


def test_me_returns_active_csrf_token_for_session(client):
    _csrf, _owner = _bootstrap(client)
    me = client.get("/api/v1/auth/me")
    assert me.status_code == 200, me.text
    csrf = me.json()["csrf_token"]
    assert csrf

    created = client.post(
        "/api/v1/projects",
        json={"slug": "from-me", "name": "From me"},
        headers={"X-CSRF-Token": csrf},
    )
    assert created.status_code == 201, created.text


def test_me_hides_csrf_token_for_bearer(client, engine):
    _csrf, owner_id = _bootstrap(client)
    raw_token = "owner-bearer-token"
    with engine.begin() as connection:
        connection.execute(
            text(
                "INSERT INTO api_token "
                "(id, participant_id, name, token_hash, scopes) "
                "VALUES (:id, :pid, 'me', :hash, ARRAY['me:read'])"
            ),
            {
                "id": uuid.uuid4(),
                "pid": uuid.UUID(owner_id),
                "hash": hash_token(raw_token),
            },
        )

    me = client.get(
        "/api/v1/auth/me",
        headers={"Authorization": f"Bearer {raw_token}"},
    )
    assert me.status_code == 200, me.text
    assert me.json()["auth"] == "bearer"
    assert me.json()["csrf_token"] is None


def test_project_list_includes_role(client):
    csrf, _owner = _bootstrap(client)
    project = _create_project(client, csrf)
    member_id = _create_participant(client, csrf)
    added = client.post(
        f"/api/v1/projects/{project['id']}/members",
        json={"participant_id": member_id, "role": "member"},
        headers={"X-CSRF-Token": csrf},
    )
    assert added.status_code == 201, added.text

    owner_list = client.get("/api/v1/projects")
    assert owner_list.status_code == 200
    owner_item = owner_list.json()["projects"][0]
    assert owner_item["role"] == "owner"
    assert owner_item["is_instance_admin"] is True

    with TestClient(client.app) as member:
        member_csrf = _login(member, email=MEMBER_EMAIL, password=MEMBER_PASSWORD)
        assert member_csrf
        member_list = member.get("/api/v1/projects")
        assert member_list.status_code == 200
        item = member_list.json()["projects"][0]
        assert item["id"] == project["id"]
        assert item["role"] == "member"
        assert item["is_instance_admin"] is False


def test_spec_revisions_listing_and_isolation(client):
    csrf, _owner = _bootstrap(client)
    project = _create_project(client, csrf)
    task = _create_task(client, csrf, project_id=project["id"])

    first = client.post(
        f"/api/v1/tasks/{task['id']}/spec-revisions",
        json={"body": "first spec", "expected_version": task["version"]},
        headers={"X-CSRF-Token": csrf},
    )
    assert first.status_code == 201, first.text
    revision = first.json()["spec_revision"]
    assert revision["number"] == 1

    updated = client.get(f"/api/v1/tasks/{task['id']}")
    second = client.post(
        f"/api/v1/tasks/{task['id']}/spec-revisions",
        json={"body": "second spec", "expected_version": updated.json()["task"]["version"]},
        headers={"X-CSRF-Token": csrf},
    )
    assert second.status_code == 201, second.text

    listed = client.get(f"/api/v1/tasks/{task['id']}/spec-revisions")
    assert listed.status_code == 200
    revisions = listed.json()["spec_revisions"]
    assert [r["number"] for r in revisions] == [1, 2]
    assert [r["body"] for r in revisions] == ["first spec", "second spec"]
    assert revisions[0]["created_by"]

    _create_participant(client, csrf)
    with TestClient(client.app) as other:
        other_csrf = _login(other, email=MEMBER_EMAIL, password=MEMBER_PASSWORD)
        assert other_csrf
        denied = other.get(f"/api/v1/tasks/{task['id']}/spec-revisions")
        assert denied.status_code == 404
