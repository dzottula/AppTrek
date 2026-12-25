"""DOG-01.5 R2: minimal project colleague-catalog — permission matrix and
response shape.

The catalog serves project team assembly: the owner and project admins of
that specific project may read it; a plain member, a user of another
project, a user without any access and an instance administrator without
project membership are refused (global powers are not widened). The answer
carries only the data needed to pick a colleague and show its state.

Requires a real PostgreSQL (``APPTREK_IT=1``).
"""

import pathlib
import uuid
from contextlib import contextmanager

import pytest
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
    "idempotency_key, job, outbox_event, audit_event, plan_login, "
    "operation_observation, chat_plan, login_attempt, login_challenge, "
    "totp_backup_code, api_token, session, invitation, membership, "
    "human_account, ai_profile, task_vote, decision, proposal, "
    "message_revision, message, discussion, instance_settings, "
    "task_event, evidence, approval, review, submission, run, "
    "assignment_blocker, assignment, spec_revision, task, project_policy, "
    "repository_metadata, model_budget, model_run, colleague_tool_call, "
    "context_manifest, task_proposal, colleague_run, document_revision, "
    "document, colleague_revision, colleague, model_config, "
    "model_provider, participant, project "
    "RESTART IDENTITY CASCADE"
)


@pytest.fixture(autouse=True)
def _clean_database(postgres_url: str):
    from alembic import command
    from alembic.config import Config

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
        app_secret_key="unit-test-secret-key-for-dog015-catalog",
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
    owner_id = response.json()["participant"]["id"]
    csrf = _login(client, email=OWNER_EMAIL, password=OWNER_PASSWORD)
    return csrf, owner_id


def _human(
    client: TestClient,
    csrf: str,
    *,
    handle: str,
    email: str,
    password: str = "a long test password",
) -> dict:
    response = client.post(
        "/api/v1/participants",
        json={"handle": handle, "display_name": handle.title(), "email": email, "password": password},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["participant"]


def _colleague(client: TestClient, csrf: str, handle: str) -> dict:
    response = client.post(
        "/api/v1/colleagues",
        json={"name": handle.title(), "handle": handle, "role": "developer", "kind": "external"},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["colleague"]


def _project(client: TestClient, csrf: str, slug: str) -> dict:
    response = client.post(
        "/api/v1/projects",
        json={"slug": slug, "name": slug.title()},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["project"]


def _member(client: TestClient, csrf: str, project_id: str, participant_id: str, role="member"):
    response = client.post(
        f"/api/v1/projects/{project_id}/members",
        json={"participant_id": participant_id, "role": role},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text


def test_catalog_permissions_and_minimal_shape(client):
    """Five-role matrix + allowed response keys + the owner team flow."""

    csrf, owner_id = _bootstrap(client)

    colleague = _colleague(client, csrf, "catalogworker")
    project = _project(client, csrf, "catalogp")

    # Owner of another project (member of THIS one? no — plain member here).
    plain_member = _human(
        client, csrf, handle="catmember", email="catmember@example.com"
    )
    stranger = _human(
        client, csrf, handle="catstranger", email="catstranger@example.com"
    )
    outsider = _human(
        client, csrf, handle="catoutsider", email="catoutsider@example.com"
    )
    admin = _human(client, csrf, handle="catadmin", email="catadmin@example.com")
    _member(client, csrf, project["id"], plain_member["id"])
    # stranger is an admin of another project only.
    other_project = _project(client, csrf, "catalogother")
    _member(client, csrf, other_project["id"], stranger["id"], role="admin")

    catalog_url = f"/api/v1/projects/{project['id']}/colleague-catalog"

    # Owner: allowed.
    own = client.get(catalog_url)
    assert own.status_code == 200, own.text
    entries = own.json()["colleagues"]
    assert [entry["id"] for entry in entries] == [colleague["id"]]
    # R2: only the minimal selection/state fields; no persona, no model or
    # provider configuration, no executor-infrastructure details.
    allowed_keys = {
        "id",
        "name",
        "handle",
        "portrait_path",
        "kind",
        "status",
        "participant_id",
    }
    assert set(entries[0]) <= allowed_keys, entries[0]
    assert set(entries[0]) == allowed_keys
    assert entries[0]["status"] == "active"
    assert entries[0]["participant_id"] == colleague["participant_id"]

    # Plain member of the project: refused.
    csrf_member = _login(client, email="catmember@example.com", password="a long test password")
    denied = client.get(catalog_url, headers={"X-CSRF-Token": csrf_member})
    assert denied.status_code == 403, denied.text

    # Administrator of another project, no membership here: refused.
    csrf_stranger = _login(client, email="catstranger@example.com", password="a long test password")
    denied = client.get(catalog_url, headers={"X-CSRF-Token": csrf_stranger})
    assert denied.status_code == 403, denied.text

    # User without any project access: refused.
    csrf_outsider = _login(client, email="catoutsider@example.com", password="a long test password")
    denied = client.get(catalog_url, headers={"X-CSRF-Token": csrf_outsider})
    assert denied.status_code == 403, denied.text

    # Instance administrator without project membership: the module contract
    # keeps project team management to the project's own owner/admins.
    with _engine(client) as connection:
        connection.execute(
            text(
                "INSERT INTO membership (id, participant_id, scope_kind, scope_id, "
                "role, functions) VALUES (gen_random_uuid(), :p, 'instance', NULL, "
                "'admin', '[]'::jsonb)"
            ),
            {"p": admin["id"]},
        )
    csrf_admin = _login(client, email="catadmin@example.com", password="a long test password")
    denied = client.get(catalog_url, headers={"X-CSRF-Token": csrf_admin})
    assert denied.status_code == 403, denied.text
    # ...while the global colleague catalog stays available to them.
    global_catalog = client.get("/api/v1/colleagues", headers={"X-CSRF-Token": csrf_admin})
    assert global_catalog.status_code == 200, global_catalog.text

    # Owner team flow over the catalog: add, functions change, exclude —
    # project powers only, no global widening.
    csrf = _login(client, email=OWNER_EMAIL, password=OWNER_PASSWORD)
    add = client.post(
        f"/api/v1/projects/{project['id']}/members",
        json={"participant_id": colleague["participant_id"], "role": "member"},
        headers={"X-CSRF-Token": csrf},
    )
    assert add.status_code == 201, add.text
    members_now = client.get(
        f"/api/v1/projects/{project['id']}/members", headers={"X-CSRF-Token": csrf}
    ).json()["members"]
    expected = {m["participant_id"]: m["functions"] for m in members_now}
    functions_map = dict(expected)
    functions_map[colleague["participant_id"]] = ["coder"]
    functions = client.put(
        f"/api/v1/projects/{project['id']}/functions",
        json={"expected": expected, "functions": functions_map},
        headers={"X-CSRF-Token": csrf},
    )
    assert functions.status_code == 200, functions.text
    remove = client.delete(
        f"/api/v1/projects/{project['id']}/members/{colleague['participant_id']}",
        headers={"X-CSRF-Token": csrf},
    )
    assert remove.status_code == 200, remove.text
    # A stranger cannot manage this project's team.
    foreign_add = client.post(
        f"/api/v1/projects/{project['id']}/members",
        json={"participant_id": colleague["participant_id"], "role": "member"},
        headers={"X-CSRF-Token": csrf_stranger},
    )
    assert foreign_add.status_code in (403, 404), foreign_add.text


@contextmanager
def _engine(client: TestClient):
    engine = create_engine(client.app.state.settings.database_url)
    try:
        with engine.begin() as connection:
            yield connection
    finally:
        engine.dispose()
