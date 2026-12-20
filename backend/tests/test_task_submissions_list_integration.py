"""Integration tests for ``GET /api/v1/tasks/{task_id}/submissions`` (CL-07).

A project member sees every submission of the task ordered oldest first;
an outsider and an instance admin without project membership get ``404``.
Requires a real PostgreSQL (``APPTREK_IT=1``).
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
MEMBER_EMAIL = "reviewer@example.com"
MEMBER_PASSWORD = "another long password"
MEMBER_HANDLE = "reviewer"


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


def _add_member(
    client: TestClient,
    csrf: str,
    *,
    project_id: str,
    participant_id: str,
    role: str = "member",
) -> None:
    response = client.post(
        f"/api/v1/projects/{project_id}/members",
        json={"participant_id": participant_id, "role": role},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text


def _create_project(
    client: TestClient, csrf: str, *, slug: str = "alpha"
) -> dict:
    response = client.post(
        "/api/v1/projects",
        json={"slug": slug, "name": "Alpha"},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["project"]


def _create_task(
    client: TestClient,
    csrf: str,
    *,
    project_id: str,
    title: str = "Task",
) -> dict:
    response = client.post(
        f"/api/v1/projects/{project_id}/tasks",
        json={
            "title": title,
            "risk": "low",
            "autonomy": "a1",
            "formality": "l1",
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["task"]


def _command(
    client: TestClient,
    csrf: str,
    task_id: str,
    command: str,
    expected_version: int,
    **extra,
):
    return client.post(
        f"/api/v1/tasks/{task_id}/commands",
        json={
            "command": command,
            "expected_version": expected_version,
            **extra,
        },
        headers={"X-CSRF-Token": csrf},
    )


def _spec(
    client: TestClient, csrf: str, task_id: str, expected_version: int
):
    return client.post(
        f"/api/v1/tasks/{task_id}/spec-revisions",
        json={
            "body": "spec body",
            "expected_version": expected_version,
        },
        headers={"X-CSRF-Token": csrf},
    )


def _submission(
    client: TestClient, csrf: str, task_id: str, summary: str
):
    return client.post(
        f"/api/v1/tasks/{task_id}/submissions",
        json={"summary": summary, "payload": {}},
        headers={"X-CSRF-Token": csrf},
    )


def _move_to_in_progress(
    client: TestClient, csrf: str, task_id: str, owner_id: str
) -> None:
    assert _command(client, csrf, task_id, "plan", 1).status_code == 200
    assert (
        _command(
            client,
            csrf,
            task_id,
            "start",
            2,
            assignee_participant_id=owner_id,
        ).status_code
        == 200
    )
    assert _spec(client, csrf, task_id, 3).status_code == 201


def test_submissions_list_returns_created_submissions_oldest_first(
    client, app
):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    task = _create_task(client, csrf, project_id=project["id"])
    task_id = task["id"]
    _move_to_in_progress(client, csrf, task_id, owner_id)

    first = _submission(client, csrf, task_id, "first implementation")
    assert first.status_code == 201, first.text
    first_id = first.json()["submission"]["id"]

    second = _submission(client, csrf, task_id, "second attempt")
    assert second.status_code == 201, second.text
    second_id = second.json()["submission"]["id"]

    member_id = _create_participant(client, csrf)
    _add_member(
        client, csrf, project_id=project["id"], participant_id=member_id
    )
    with TestClient(app) as member:
        member_csrf = _login(
            member, email=MEMBER_EMAIL, password=MEMBER_PASSWORD
        )
        listed = member.get(f"/api/v1/tasks/{task_id}/submissions")
        assert listed.status_code == 200, listed.text
        submissions = listed.json()["submissions"]
        assert [s["id"] for s in submissions] == [first_id, second_id]
        assert submissions[0]["summary"] == "first implementation"
        assert submissions[1]["summary"] == "second attempt"
        assert submissions[0]["created_by"] == owner_id
        assert submissions[1]["created_by"] == owner_id
        assert submissions[0]["created_at"] <= submissions[1]["created_at"]

    listed_as_owner = client.get(f"/api/v1/tasks/{task_id}/submissions")
    assert listed_as_owner.status_code == 200, listed_as_owner.text
    assert [s["id"] for s in listed_as_owner.json()["submissions"]] == [
        first_id,
        second_id,
    ]


def test_submissions_list_is_empty_before_any_submission(client):
    csrf, _ = _bootstrap(client)
    project = _create_project(client, csrf)
    task = _create_task(client, csrf, project_id=project["id"])

    listed = client.get(f"/api/v1/tasks/{task['id']}/submissions")
    assert listed.status_code == 200, listed.text
    assert listed.json()["submissions"] == []


def test_submissions_list_is_404_for_outsider_and_instance_admin(
    client, app, engine
):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    task = _create_task(client, csrf, project_id=project["id"])
    task_id = task["id"]
    _move_to_in_progress(client, csrf, task_id, owner_id)
    submission = _submission(client, csrf, task_id, "implemented")
    assert submission.status_code == 201, submission.text

    outsider_id = _create_participant(
        client,
        csrf,
        handle="outsider",
        email="outsider@example.com",
        password="outsider long password",
    )
    with engine.begin() as connection:
        connection.execute(
            text(
                "INSERT INTO membership "
                "(id, participant_id, scope_kind, scope_id, role) "
                "VALUES (gen_random_uuid(), :pid, 'instance', NULL, 'admin')"
            ),
            {"pid": outsider_id},
        )

    with TestClient(app) as outsider:
        outsider_csrf = _login(
            outsider, email="outsider@example.com", password="outsider long password"
        )
        assert outsider_csrf
        assert (
            outsider.get(f"/api/v1/tasks/{task_id}/submissions").status_code
            == 404
        )

    assert client.get(f"/api/v1/tasks/{task_id}/submissions").status_code == 200


def test_matrix_snapshot_reassignment_and_revocation(client):
    csrf, owner = _bootstrap(client)
    project = _create_project(client, csrf)["id"]
    peer = _create_participant(client, csrf)
    _add_member(client, csrf, project_id=project, participant_id=peer)
    headers = {"X-CSRF-Token": csrf}
    base = f"/api/v1/projects/{project}"
    blank = {owner: [], peer: []}
    matrix = {owner: ["manager", "coder"], peer: ["reviewer", "architect"]}
    put = client.put(f"{base}/functions", headers=headers,
                     json={"expected": blank, "functions": matrix})
    assert put.status_code == 200, put.text
    assert {m["role"] for m in put.json()["members"]} == {"member", "owner"}
    assert client.put(f"{base}/functions", headers=headers,
                      json={"expected": blank, "functions": blank}).status_code == 409
    created = client.post(f"{base}/tasks", headers=headers, json={"title": "Feature", "complexity": 3})
    assert created.status_code == 201, created.text
    task = created.json()["task"]
    team = {"manager": owner, "coder": owner, "architect": peer, "reviewer": peer}
    assert task["team"] == team
    url = "/api/v1/tasks/" + task["id"]
    assert client.put(f"{base}/functions", headers=headers,
                      json={"expected": matrix, "functions": blank}).status_code == 200
    assert client.get(url).json()["task"]["team"] == team
    assert client.patch(url, headers=headers, json={
        "expected_version": 1, "team": {**team, "reviewer": owner}
    }).status_code == 409
    _move_to_in_progress(client, csrf, task["id"], owner)
    assert _submission(client, csrf, task["id"], "before").status_code == 201
    version = client.get(url).json()["task"]["version"]
    body = {"expected_version": version, "team": {**team, "manager": peer}}
    change = client.patch(url, headers=headers, json=body)
    assert change.status_code == 200, change.text
    updated = change.json()["task"]
    assert updated["team_revision"] == 1
    assert updated["state"] == "planned" and updated["assignee_participant_id"] is None
    assert client.patch(url, headers=headers, json=body).status_code == 409
    _add_member(client, csrf, project_id=project, participant_id=peer, role="viewer")
    assert _command(client, csrf, task["id"], "start", updated["version"]).status_code == 409
    _add_member(client, csrf, project_id=project, participant_id=peer)
    start = _command(client, csrf, task["id"], "start", updated["version"])
    assert start.status_code == 200, start.text
    assert _command(client, csrf, task["id"], "submit_review",
                    start.json()["task"]["version"]).status_code == 409


def test_manager_function_never_grants_admin(client):
    csrf, owner = _bootstrap(client)
    project = _create_project(client, csrf)["id"]
    peer = _create_participant(client, csrf)
    headers = {"X-CSRF-Token": csrf}
    base = f"/api/v1/projects/{project}"
    body = {"participant_id": peer, "role": "member", "initial_function": "manager",
            "require_new": True}
    created = client.post(f"{base}/members", headers=headers, json=body)
    assert created.status_code == 201, created.text
    assert created.json()["member"]["functions"] == ["manager"]
    assert created.json()["member"]["role"] == "member"
    assert client.post(f"{base}/members", headers=headers,
                       json={**body, "role": "admin"}).status_code == 409
    peer_csrf = _login(client, email=MEMBER_EMAIL, password=MEMBER_PASSWORD)
    matrix = {owner: [], peer: ["manager"]}
    assert client.put(f"{base}/functions", headers={"X-CSRF-Token": peer_csrf},
                      json={"expected": matrix, "functions": matrix}).status_code == 403
