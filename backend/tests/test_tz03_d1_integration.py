"""Integration tests for ТЗ-03 package D1: harness tokens and REST L1.

These tests require a real PostgreSQL database (``APPTREK_IT=1``).
"""

import pathlib
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text

from app.config import Settings
from app.core.errors import DomainError
from app.main import create_app
from app.services import harness as harness_service
from app.services.auth import utcnow

BACKEND_DIR = pathlib.Path(__file__).resolve().parents[1]

pytestmark = pytest.mark.integration

OWNER_EMAIL = "owner@example.com"
OWNER_PASSWORD = "correct horse battery staple"
OWNER_HANDLE = "owner"
MEMBER_EMAIL = "member@example.com"
MEMBER_PASSWORD = "another long password"
MEMBER_HANDLE = "member"

HARNESS_SCOPES = [
    "assignment:read",
    "assignment:claim",
    "submission:write",
    "blocker:write",
    "review:request",
]

DEFAULT_CRITERIA = [
    {
        "key": "unit-tests",
        "title": "Unit tests pass",
        "required": True,
        "evidence_kind": "manual",
    }
]

TRUNCATE = (
    "TRUNCATE TABLE "
    "idempotency_key, job, outbox_event, audit_event, "
    "login_attempt, login_challenge, "
    "totp_backup_code, api_token, session, invitation, "
    "membership, human_account, ai_profile, "
    "task_vote, decision, proposal, message_revision, "
    "message, discussion, instance_settings, "
    "task_event, evidence, approval, review, submission, "
    "run, assignment_blocker, assignment, spec_revision, "
    "task, project_policy, "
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
        app_secret_key="unit-test-secret-key-for-harness",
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


# --------------------------------------------------------------------------- helpers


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
        json={"slug": slug, "name": slug.title()},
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
        json={"title": title, "risk": "low", "autonomy": "a1", "formality": "l1"},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["task"]


def _command(
    client: TestClient,
    csrf: str,
    task_id: str,
    command_name: str,
    expected_version: int,
    **extra,
):
    return client.post(
        f"/api/v1/tasks/{task_id}/commands",
        json={
            "command": command_name,
            "expected_version": expected_version,
            **extra,
        },
        headers={"X-CSRF-Token": csrf},
    )


def _spec(client: TestClient, csrf: str, task_id: str, expected_version: int):
    return client.post(
        f"/api/v1/tasks/{task_id}/spec-revisions",
        json={
            "body": "harness spec",
            "expected_version": expected_version,
            "criteria": DEFAULT_CRITERIA,
        },
        headers={"X-CSRF-Token": csrf},
    )


def _open_assignment(
    client: TestClient,
    csrf: str,
    *,
    project_id: str,
    assignee_id: str,
    title: str = "Task",
) -> tuple[str, str]:
    """Create a task, plan and start it, returning ``(task_id, assignment_id)``."""

    task = _create_task(client, csrf, project_id=project_id, title=title)
    task_id = task["id"]
    assert _command(client, csrf, task_id, "plan", 1).status_code == 200
    started = _command(
        client,
        csrf,
        task_id,
        "start",
        2,
        assignee_participant_id=assignee_id,
    )
    assert started.status_code == 200, started.text
    assert _spec(client, csrf, task_id, 3).status_code == 201
    return task_id, _assignment_id(client.app, task_id)


def _assignment_id(app, task_id: str) -> str:
    engine = create_engine(app.state.settings.database_url)
    try:
        with engine.begin() as connection:
            return str(
                connection.execute(
                    text(
                        "SELECT id FROM assignment "
                        "WHERE task_id = :t AND released_at IS NULL"
                    ),
                    {"t": task_id},
                ).scalar_one()
            )
    finally:
        engine.dispose()


def _issue_token(
    client: TestClient,
    csrf: str,
    *,
    project_id: str,
    scopes: list[str] | None = None,
    assignment_id: str | None = None,
    name: str = "harness",
) -> dict:
    response = client.post(
        f"/api/v1/projects/{project_id}/tokens",
        json={
            "name": name,
            "scopes": scopes or HARNESS_SCOPES,
            "assignment_id": assignment_id,
            "expires_in_days": 7,
        },
        headers={
            "X-CSRF-Token": csrf,
            "Idempotency-Key": uuid.uuid4().hex,
        },
    )
    assert response.status_code == 201, response.text
    return response.json()


def _auth(raw_token: str) -> dict:
    return {"Authorization": f"Bearer {raw_token}"}


def _idem() -> dict:
    return {"Idempotency-Key": uuid.uuid4().hex}


def _claim(
    client: TestClient,
    raw_token: str,
    assignment_id: str,
    version: int,
    *,
    key: str | None = None,
):
    headers = {**_auth(raw_token), "Idempotency-Key": key or uuid.uuid4().hex}
    return client.post(
        f"/api/v1/harness/assignments/{assignment_id}/claim",
        json={"version": version},
        headers=headers,
    )


def _submit(
    client: TestClient,
    raw_token: str,
    assignment_id: str,
    version: int,
    *,
    key: str | None = None,
    branch: str = "feature/harness",
    head_sha: str = "abcdef1234567890",
    criteria: list[dict] | None = None,
):
    headers = {**_auth(raw_token), "Idempotency-Key": key or uuid.uuid4().hex}
    return client.post(
        f"/api/v1/harness/assignments/{assignment_id}/submissions",
        json={
            "version": version,
            "branch": branch,
            "head_sha": head_sha,
            "criteria": criteria
            if criteria is not None
            else [{"key": "unit-tests", "status": "passed"}],
            "evidence": [
                {
                    "kind": "test",
                    "uri_or_text": "pytest: 12 passed",
                    "criterion": "unit-tests",
                    "status": "passed",
                }
            ],
        },
        headers=headers,
    )


def _audit_actions(app, *, action: str) -> int:
    engine = create_engine(app.state.settings.database_url)
    try:
        with engine.begin() as connection:
            return int(
                connection.execute(
                    text(
                        "SELECT count(*) FROM audit_event WHERE action = :a"
                    ),
                    {"a": action},
                ).scalar_one()
            )
    finally:
        engine.dispose()


def test_project_lead_is_permanent_scoped_and_revocable(client):
    csrf, owner = _bootstrap(client)
    project = _create_project(client, csrf)["id"]
    other = _create_project(client, csrf, slug="other")["id"]
    foreign = _create_task(client, csrf, project_id=other)["id"]
    target = _create_participant(client, csrf)
    _add_member(client, csrf, project_id=project, participant_id=target)
    url = "/api/v1/harness/lead"
    reader = _issue_token(client, csrf, project_id=project, scopes=["coordination:read"])
    assert client.get(url, headers=_auth(reader["raw_token"])).status_code == 403
    _appoint_external(client, csrf, project)
    grant = _issue_token(client, csrf, project_id=project, scopes=["lead:manage"])
    auth = _auth(grant["raw_token"])
    info = client.get(url, headers=auth).json()
    actor = info["actor_id"]
    assert actor == grant["token"]["lead_participant_id"] and actor != owner
    assert info["handle"] == "ai_coord" and len(info["team"]) == 3
    assert client.get(url + "?task_id=" + foreign, headers=auth).status_code == 404
    assert client.get("/api/v1/harness/assignments", headers=auth).status_code == 403

    def send(body, key=None):
        return client.post(url + "/commands", headers={**auth, **(key or _idem())},
                           json={"project_id": project, **body})

    new = {"action": "create", "title": "Lead integration test"}
    assert send({**new, "project_id": other}).status_code == 403
    assert send({**new, "risk": "high"}).status_code == 422
    key = _idem()
    created = send(new, key)
    assert created.status_code == 200, created.text
    assert send(new, key).json() == created.json()
    task = created.json()["task"]
    assert task["created_by"] == actor
    plan = {"action": "plan", "task_id": task["id"], "version": 1}
    assert send(dict(plan, task_id=foreign)).status_code == 404
    assert send(dict(plan, action="accept")).status_code == 422
    assert send(plan).status_code == 200
    start = dict(plan, action="start", assignee_id=target)
    assert send(start).status_code == 409
    assert send(dict(start, version=2, assignee_id=actor)).status_code == 403
    result = send(dict(start, version=2))
    assert result.status_code == 200, result.text
    assert result.json()["task"]["assignee"] == target
    assert client.get(url + "?task_id=" + task["id"], headers=auth).json()["task"]["version"] == 3
    assert client.delete(f"/api/v1/projects/{project}/tokens/" + grant["token"]["id"],
                         headers={"X-CSRF-Token": csrf}).is_success
    assert send(new, key).status_code == 403
    again = _issue_token(client, csrf, project_id=project, scopes=["lead:manage"])
    assert again["token"]["lead_participant_id"] == actor
    assert _audit_actions(client.app, action="lead.create") == 1
    assert client.put(f"/api/v1/projects/{project}/lead", headers={"X-CSRF-Token":csrf},
                      json={"previous":actor, "candidate":owner, "version":2}).status_code == 200
    assert client.get(url, headers=_auth(again["raw_token"])).status_code == 403
    assert client.post(f"/api/v1/projects/{project}/lead/commands?version=3", headers={"X-CSRF-Token":csrf},
                       json={"project_id":project, **new}).status_code == 200


def test_lead_cannot_take_existing_handle_or_be_issued_by_admin(client):
    csrf, _ = _bootstrap(client)
    project = _create_project(client, csrf)["id"]
    admin = _create_participant(client, csrf, handle="codex")
    _add_member(client, csrf, project_id=project, participant_id=admin, role="admin")
    path = f"/api/v1/projects/{project}/tokens"

    def issue(scopes):
        return client.post(path, headers={"X-CSRF-Token": csrf, **_idem()},
                           json={"name": "lead", "scopes": scopes})

    assert issue(["lead:manage", "submission:write"]).status_code == 422
    assert issue(["lead:manage"]).status_code == 409
    csrf = _login(client, email=MEMBER_EMAIL, password=MEMBER_PASSWORD)
    assert issue(["lead:manage"]).status_code == 403
    assert _audit_actions(client.app, action="lead.delegate") == 0


def test_stopped_lead_cannot_replay_or_write(client):
    csrf, _ = _bootstrap(client)
    project = _create_project(client, csrf)["id"]
    _appoint_external(client, csrf, project)
    grant = _issue_token(client, csrf, project_id=project, scopes=["lead:manage"])
    auth = _auth(grant["raw_token"])
    request = dict(headers={**auth, **_idem()},
                   json={"action": "create", "project_id": project, "title": "One"})
    path = "/api/v1/harness/lead/commands"
    assert client.post(path, **request).status_code == 200
    engine = create_engine(client.app.state.settings.database_url)
    try:
        with engine.begin() as conn:
            conn.execute(text("update participant set stopped=true where id=:actor"),
                         {"actor": grant["token"]["lead_participant_id"]})
    finally:
        engine.dispose()
    assert client.post(path, **request).status_code == 409
    assert client.get("/api/v1/harness/lead", headers=auth).status_code == 409
    assert _audit_actions(client.app, action="lead.create") == 1


def test_coordination_is_separate_and_project_scoped(client):
    csrf, owner = _bootstrap(client)
    project = _create_project(client, csrf)["id"]
    other = _create_project(client, csrf, slug="other")["id"]
    _create_task(client, csrf, project_id=other, title="Private")
    task, assignment = _open_assignment(client, csrf, project_id=project, assignee_id=owner)
    url = "/api/v1/harness/coordination"
    for scopes, target in [(["coordination:read", "assignment:read"], None),
                           (["coordination:read"], assignment)]:
        assert client.post(f"/api/v1/projects/{project}/tokens",
                           json={"name": "mixed", "scopes": scopes, "assignment_id": target},
                           headers={"X-CSRF-Token": csrf, **_idem()}).status_code == 422
    reader = _issue_token(client, csrf, project_id=project, scopes=["coordination:read"])
    auth = _auth(reader["raw_token"])
    body = client.get(url, headers=auth).json()
    assert body["project_id"] == project and [t["id"] for t in body["tasks"]] == [task]
    assert "description" not in body["tasks"][0]
    assert not client.get(url + "?after=1", headers=auth).json()["tasks"]
    path = f"/api/v1/harness/assignments/{assignment}"
    assert client.get(path, headers=auth).status_code == 403
    assert client.post(path + "/claim", headers={**auth, **_idem()}, json={"version": 1}).status_code == 403
    worker = _issue_token(client, csrf, project_id=project)
    assert client.get(url, headers=_auth(worker["raw_token"])).status_code == 403


def _expire_lease(app, assignment_id: str) -> None:
    engine = create_engine(app.state.settings.database_url)
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "UPDATE assignment SET "
                    "lease_expires_at = now() - interval '1 minute', "
                    "claimed_at = now() - interval '2 hours' "
                    "WHERE id = :id"
                ),
                {"id": assignment_id},
            )
    finally:
        engine.dispose()


# --------------------------------------------------------------------------- tests


def test_project_token_issue_list_and_revoke(client, app, engine):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    _task_id, assignment_id = _open_assignment(
        client, csrf, project_id=project["id"], assignee_id=owner_id
    )

    issued = _issue_token(
        client,
        csrf,
        project_id=project["id"],
        assignment_id=assignment_id,
    )
    assert issued["raw_token"].startswith("ap_")
    assert issued["token"]["assignment_id"] == assignment_id
    assert issued["token"]["project_id"] == project["id"]
    assert set(issued["token"]["scopes"]) == set(HARNESS_SCOPES)

    listed = client.get(f"/api/v1/projects/{project['id']}/tokens")
    assert listed.status_code == 200, listed.text
    assert "raw_token" not in listed.text

    pulled = client.get(
        "/api/v1/harness/assignments", headers=_auth(issued["raw_token"])
    )
    assert pulled.status_code == 200, pulled.text
    assert pulled.json()["assignments"][0]["id"] == assignment_id

    revoked = client.delete(
        f"/api/v1/projects/{project['id']}/tokens/{issued['token']['id']}",
        headers={"X-CSRF-Token": csrf},
    )
    assert revoked.status_code == 200, revoked.text

    denied = client.get(
        "/api/v1/harness/assignments", headers=_auth(issued["raw_token"])
    )
    assert denied.status_code == 403, denied.text
    assert denied.json()["reason_code"] == "token_revoked"


def test_token_issue_idempotency_never_stores_raw_token(
    client, app, engine
):
    csrf, _owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    key = uuid.uuid4().hex
    body = {
        "name": "harness",
        "scopes": list(HARNESS_SCOPES),
        "assignment_id": None,
        "expires_in_days": 1,
    }
    headers = {"X-CSRF-Token": csrf, "Idempotency-Key": key}
    first = client.post(
        f"/api/v1/projects/{project['id']}/tokens",
        json=body,
        headers=headers,
    )
    assert first.status_code == 201, first.text
    assert first.json()["raw_token"].startswith("ap_")

    replayed = client.post(
        f"/api/v1/projects/{project['id']}/tokens",
        json=body,
        headers=headers,
    )
    assert replayed.status_code == 201, replayed.text
    assert "raw_token" not in replayed.json()
    assert replayed.json()["token"]["id"] == first.json()["token"]["id"]

    with engine.connect() as connection:
        stored = connection.execute(
            text(
                "SELECT response_body FROM idempotency_key WHERE key = :key"
            ),
            {"key": key},
        ).scalar_one()
    assert first.json()["raw_token"] not in str(stored)


def test_harness_claim_conflict_stale_and_release(client, app):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    _task_id, assignment_id = _open_assignment(
        client, csrf, project_id=project["id"], assignee_id=owner_id
    )
    first = _issue_token(client, csrf, project_id=project["id"])
    second = _issue_token(
        client, csrf, project_id=project["id"], name="harness-2"
    )

    claimed = _claim(client, first["raw_token"], assignment_id, 1)
    assert claimed.status_code == 200, claimed.text
    assert claimed.json()["assignment"]["status"] == "claimed"
    assert claimed.json()["assignment"]["version"] == 2

    conflict = _claim(client, second["raw_token"], assignment_id, 2)
    assert conflict.status_code == 409, conflict.text
    assert conflict.json()["reason_code"] == "already_claimed"

    _expire_lease(app, assignment_id)

    stale = _claim(client, second["raw_token"], assignment_id, 2)
    assert stale.status_code == 409, stale.text
    assert stale.json()["reason_code"] == "stale_version"

    released = client.get(
        "/api/v1/harness/assignments", headers=_auth(second["raw_token"])
    )
    assert released.status_code == 200, released.text
    assert released.json()["assignments"][0]["status"] == "open"
    assert released.json()["assignments"][0]["version"] == 3

    reclaimed = _claim(client, second["raw_token"], assignment_id, 3)
    assert reclaimed.status_code == 200, reclaimed.text
    assert reclaimed.json()["assignment"]["status"] == "claimed"
    assert _audit_actions(app, action="assignment.claim_expired") == 1


def test_two_harnesses_race_for_one_claim(client, app):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    _task_id, assignment_id = _open_assignment(
        client, csrf, project_id=project["id"], assignee_id=owner_id
    )
    first = _issue_token(client, csrf, project_id=project["id"])
    second = _issue_token(
        client, csrf, project_id=project["id"], name="harness-2"
    )

    barrier = threading.Barrier(2)
    outcomes: list[str] = []
    errors: list[BaseException] = []

    def claim(raw_token: str) -> None:
        try:
            with app.state.sessionmaker() as db:
                principal = harness_service.authenticate(
                    db,
                    raw_token=raw_token,
                    settings=app.state.settings,
                    now=utcnow(),
                )
                barrier.wait(timeout=5)
                harness_service.claim_assignment(
                    db,
                    principal=principal,
                    assignment_id=uuid.UUID(assignment_id),
                    expected_version=1,
                    now=utcnow(),
                    settings=app.state.settings,
                )
                db.commit()
                outcomes.append("claimed")
        except DomainError as exc:
            outcomes.append(exc.reason_code)
        except BaseException as exc:  # noqa: BLE001 - surfaced by the test
            errors.append(exc)

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [
            pool.submit(claim, first["raw_token"]),
            pool.submit(claim, second["raw_token"]),
        ]
        for future in futures:
            future.result(timeout=15)

    assert not errors, errors
    assert sorted(outcomes) == ["already_claimed", "claimed"]

    engine = create_engine(app.state.settings.database_url)
    try:
        with engine.connect() as connection:
            claim_token, version = connection.execute(
                text(
                    "SELECT claim_token_id, version FROM assignment "
                    "WHERE id = :id"
                ),
                {"id": assignment_id},
            ).one()
    finally:
        engine.dispose()
    assert str(claim_token) in {first["token"]["id"], second["token"]["id"]}
    assert version == 2


def test_harness_submission_review_and_idempotency(client, app, engine):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    task_id, assignment_id = _open_assignment(
        client, csrf, project_id=project["id"], assignee_id=owner_id
    )
    token = _issue_token(client, csrf, project_id=project["id"])
    raw = token["raw_token"]

    assert _claim(client, raw, assignment_id, 1).status_code == 200

    key = uuid.uuid4().hex
    submitted = _submit(client, raw, assignment_id, 2, key=key)
    assert submitted.status_code == 201, submitted.text
    body = submitted.json()
    submission_id = body["submission"]["id"]
    assert body["assignment"]["version"] == 3

    replay = _submit(client, raw, assignment_id, 2, key=key)
    assert replay.status_code == 201, replay.text
    assert replay.json()["submission"]["id"] == submission_id

    conflict = _submit(
        client, raw, assignment_id, 2, key=key, branch="feature/other"
    )
    assert conflict.status_code == 409, conflict.text
    assert conflict.json()["reason_code"] == "idempotency_conflict"

    with engine.begin() as connection:
        evidence = connection.execute(
            text(
                "SELECT count(*) FROM evidence "
                "WHERE submission_id = :s AND source_kind = 'harness'"
            ),
            {"s": submission_id},
        ).scalar_one()
    assert evidence == 1

    reviewed = client.post(
        f"/api/v1/harness/submissions/{submission_id}/review",
        json={"version": 3},
        headers={**_auth(raw), **_idem()},
    )
    assert reviewed.status_code == 200, reviewed.text
    assert reviewed.json()["task"]["state"] == "in_review"

    status = client.get(
        f"/api/v1/harness/assignments/{assignment_id}/status",
        headers=_auth(raw),
    )
    assert status.status_code == 200, status.text
    assert status.json()["submission"]["id"] == submission_id
    assert "independent_review" in status.json()["waiting"]


def test_harness_scope_and_assignment_binding(client, app):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    task_a, assignment_a = _open_assignment(
        client, csrf, project_id=project["id"], assignee_id=owner_id, title="A"
    )
    _task_b, assignment_b = _open_assignment(
        client, csrf, project_id=project["id"], assignee_id=owner_id, title="B"
    )
    other = _create_project(client, csrf, slug="beta")
    _task_c, assignment_c = _open_assignment(
        client, csrf, project_id=other["id"], assignee_id=owner_id, title="C"
    )

    reader = _issue_token(
        client,
        csrf,
        project_id=project["id"],
        scopes=["assignment:read"],
        name="read-only",
    )
    denied = _claim(client, reader["raw_token"], assignment_a, 1)
    assert denied.status_code == 403, denied.text
    assert denied.json()["reason_code"] == "insufficient_scope"

    bound = _issue_token(
        client,
        csrf,
        project_id=project["id"],
        assignment_id=assignment_a,
    )
    allowed = client.get(
        f"/api/v1/harness/assignments/{assignment_a}",
        headers=_auth(bound["raw_token"]),
    )
    assert allowed.status_code == 200, allowed.text

    sibling = client.get(
        f"/api/v1/harness/assignments/{assignment_b}",
        headers=_auth(bound["raw_token"]),
    )
    assert sibling.status_code == 403, sibling.text
    assert sibling.json()["reason_code"] == "token_scope_mismatch"

    foreign = client.get(
        f"/api/v1/harness/assignments/{assignment_c}",
        headers=_auth(bound["raw_token"]),
    )
    assert foreign.status_code == 403, foreign.text
    assert foreign.json()["reason_code"] == "token_scope_mismatch"

    legacy = client.post(
        "/api/v1/tokens",
        json={"name": "legacy", "scopes": ["tasks:read"], "expires_in_days": 7},
        headers={"X-CSRF-Token": csrf},
    )
    assert legacy.status_code == 201, legacy.text
    legacy_raw = legacy.json()["token"]
    mismatch = client.get(
        f"/api/v1/harness/assignments/{assignment_a}",
        headers=_auth(legacy_raw),
    )
    assert mismatch.status_code == 403, mismatch.text
    assert mismatch.json()["reason_code"] == "token_scope_mismatch"


def test_harness_blocker_and_human_resolution(client, app):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    _task_id, assignment_id = _open_assignment(
        client, csrf, project_id=project["id"], assignee_id=owner_id
    )
    token = _issue_token(client, csrf, project_id=project["id"])
    raw = token["raw_token"]
    assert _claim(client, raw, assignment_id, 1).status_code == 200

    created = client.post(
        f"/api/v1/harness/assignments/{assignment_id}/blockers",
        json={
            "version": 2,
            "reason": "need a database snapshot",
            "needs_human": True,
            "links": ["https://example.invalid/run/1"],
        },
        headers={**_auth(raw), **_idem()},
    )
    assert created.status_code == 201, created.text
    blocker_id = created.json()["blocker"]["id"]

    status = client.get(
        f"/api/v1/harness/assignments/{assignment_id}/status",
        headers=_auth(raw),
    )
    assert status.status_code == 200, status.text
    assert "human_blocker" in status.json()["waiting"]

    blocked = client.get(
        f"/api/v1/projects/{project['id']}/assignments/{assignment_id}"
        "/blockers"
    )
    assert blocked.status_code == 200, blocked.text
    assert blocked.json()["blockers"][0]["resolved_at"] is None

    resolved = client.post(
        f"/api/v1/projects/{project['id']}/assignments/{assignment_id}"
        f"/blockers/{blocker_id}/resolve",
        json={"comment": "snapshot restored"},
        headers={"X-CSRF-Token": csrf},
    )
    assert resolved.status_code == 200, resolved.text
    assert resolved.json()["blocker"]["resolution_comment"] == "snapshot restored"

    after = client.get(
        f"/api/v1/harness/assignments/{assignment_id}/status",
        headers=_auth(raw),
    )
    assert after.status_code == 200, after.text
    assert "human_blocker" not in after.json()["waiting"]


def test_harness_token_expiry_and_project_stop(client, app, engine):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    _task_id, assignment_id = _open_assignment(
        client, csrf, project_id=project["id"], assignee_id=owner_id
    )
    token = _issue_token(client, csrf, project_id=project["id"])
    raw = token["raw_token"]

    with engine.begin() as connection:
        connection.execute(
            text(
                "UPDATE api_token SET expires_at = now() - interval '1 hour' "
                "WHERE id = :id"
            ),
            {"id": token["token"]["id"]},
        )
    expired = client.get(
        f"/api/v1/harness/assignments/{assignment_id}", headers=_auth(raw)
    )
    assert expired.status_code == 403, expired.text
    assert expired.json()["reason_code"] == "token_expired"

    fresh = _issue_token(
        client, csrf, project_id=project["id"], name="harness-fresh"
    )
    with engine.begin() as connection:
        connection.execute(
            text("UPDATE project SET stopped = true WHERE id = :id"),
            {"id": project["id"]},
        )
    stopped = client.get(
        f"/api/v1/harness/assignments/{assignment_id}",
        headers=_auth(fresh["raw_token"]),
    )
    assert stopped.status_code == 409, stopped.text
    assert stopped.json()["reason_code"] == "stopped_project"


def test_only_project_admin_can_issue_tokens(client, app):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    _open_assignment(
        client, csrf, project_id=project["id"], assignee_id=owner_id
    )
    member_id = _create_participant(client, csrf)
    _add_member(
        client,
        csrf,
        project_id=project["id"],
        participant_id=member_id,
        role="member",
    )
    with TestClient(client.app) as member:
        member_csrf = _login(
            member, email=MEMBER_EMAIL, password=MEMBER_PASSWORD
        )
        denied = member.post(
            f"/api/v1/projects/{project['id']}/tokens",
            json={"name": "nope", "scopes": ["assignment:read"]},
            headers={
                "X-CSRF-Token": member_csrf,
                "Idempotency-Key": uuid.uuid4().hex,
            },
        )
        assert denied.status_code == 403, denied.text
        assert denied.json()["reason_code"] == "insufficient_role"


def test_harness_ignores_session_cookie(client, app):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    _task_id, assignment_id = _open_assignment(
        client, csrf, project_id=project["id"], assignee_id=owner_id
    )
    issued = _issue_token(
        client,
        csrf,
        project_id=project["id"],
        assignment_id=assignment_id,
    )

    # The TestClient already holds the owner's session cookie. The harness
    # endpoints must still require an explicit bearer token.
    without_bearer = client.get("/api/v1/harness/assignments")
    assert without_bearer.status_code == 401, without_bearer.text

    with_bearer = client.get(
        "/api/v1/harness/assignments",
        headers=_auth(issued["raw_token"]),
    )
    assert with_bearer.status_code == 200, with_bearer.text

    # A harness token is not a browser session and cannot manage tokens.
    not_a_session = client.get(
        f"/api/v1/projects/{project['id']}/tokens",
        headers=_auth(issued["raw_token"]),
    )
    assert not_a_session.status_code == 403, not_a_session.text


@pytest.fixture
def claimed_work(client):
    csrf, owner = _bootstrap(client)
    project = _create_project(client, csrf)
    task, assignment = _open_assignment(
        client, csrf, project_id=project["id"], assignee_id=owner
    )
    raw = _issue_token(client, csrf, project_id=project["id"], assignment_id=assignment)["raw_token"]
    claim = _claim(client, raw, assignment, 1)
    assert claim.status_code == 200, claim.text
    return csrf, project["id"], task, assignment, raw, claim.json()["assignment"]


def _replace_spec(client, csrf, task, body="different requirements"):
    response = client.post(
        f"/api/v1/tasks/{task}/spec-revisions",
        json={"body": body, "expected_version": 4, "criteria": DEFAULT_CRITERIA},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text


def test_claim_pins_revision_even_if_criteria_unchanged(client, claimed_work, engine):
    csrf, _, task, assignment, raw, claim = claimed_work
    _replace_spec(client, csrf, task)
    key = uuid.uuid4().hex
    for _ in range(2):
        stale = _submit(client, raw, assignment, 2, key=key)
        assert stale.status_code == 409, stale.text
        assert stale.json()["reason_code"] == "stale_spec"
    with engine.connect() as conn:
        assert conn.scalar(text("select count(*) from submission")) == 0
        assert conn.scalar(text("select count(*) from evidence")) == 0
    fresh = _claim(client, raw, assignment, 2).json()["assignment"]
    assert fresh["claim_spec_revision_id"] != claim["claim_spec_revision_id"]
    assert fresh["version"] == 3
    assert _submit(client, raw, assignment, 2).status_code == 409
    assert _submit(client, raw, assignment, 3).status_code == 201
    with engine.connect() as conn:
        assert str(conn.scalar(text("select spec_revision_id from submission"))) == fresh["claim_spec_revision_id"]


def test_bound_token_still_requires_own_claim(client, claimed_work):
    csrf, project, _, assignment, _, _ = claimed_work
    other = _issue_token(client, csrf, project_id=project, assignment_id=assignment, name="second")
    result = _submit(client, other["raw_token"], assignment, 2)
    assert result.status_code == 409, result.text
    assert result.json()["reason_code"] == "not_claimed"


def test_exact_review_target(client, claimed_work):
    csrf, _, task, assignment, raw, _ = claimed_work
    old = _submit(client, raw, assignment, 2).json()["submission"]["id"]
    path = f"/api/v1/harness/submissions/{old}/review"
    _replace_spec(client, csrf, task)
    result = client.post(path, json={"version": 3}, headers={**_auth(raw), **_idem()})
    assert result.status_code == 409, result.text
    assert result.json()["reason_code"] == "stale_spec"
    assert _claim(client, raw, assignment, 3).status_code == 200
    assert _submit(client, raw, assignment, 4).status_code == 201
    stale = client.post(path, json={"version": 5}, headers={**_auth(raw), **_idem()})
    assert stale.status_code == 409, stale.text
    assert stale.json()["reason_code"] == "stale_submission"


def test_renew_version_expiry_and_replay(client, app, claimed_work):
    csrf, project, _, assignment, raw, claim = claimed_work
    other = _issue_token(client, csrf, project_id=project, assignment_id=assignment, name="other")

    def renew(token, version, idem):
        return client.post(
            f"/api/v1/harness/assignments/{assignment}/renew",
            json={"version": version}, headers={**_auth(token), **idem},
        )

    assert renew(other["raw_token"], 2, _idem()).status_code == 409
    key = _idem()
    response = renew(raw, 2, key)
    assert response.status_code == 200, response.text
    renewed = response.json()["assignment"]
    assert renewed["version"] == 3
    assert renewed["lease_expires_at"] > claim["lease_expires_at"]
    assert renew(raw, 2, key).json() == response.json()
    assert _audit_actions(app, action="assignment.renew") == 1
    assert renew(raw, 2, _idem()).status_code == 409
    _expire_lease(app, assignment)
    assert renew(raw, 3, _idem()).status_code == 409
    assert _submit(client, raw, assignment, 3).status_code == 409


def test_context_grants_pin_one_revision_and_isolate_projects(client, claimed_work):
    csrf, project, _, assignment, raw, _ = claimed_work
    other = _create_project(client, csrf, slug="other")["id"]
    headers = {"X-CSRF-Token": csrf}
    detail = f"/api/v1/harness/assignments/{assignment}"

    def upload(pid, key, content):
        listed = client.get(
            f"/api/v1/projects/{pid}/documents", headers=headers,
        ).json()["documents"]
        payload = {"key": key, "title": key, "content": content}
        current = next((d for d in listed if d["key"] == key), None)
        if current is not None:
            # KNOW-01.2: overwriting an existing document requires proof of
            # the seen state (expected_row_version).
            payload["expected_row_version"] = current["row_version"]
        response = client.post(
            f"/api/v1/projects/{pid}/documents", headers=headers, json=payload,
        )
        assert response.status_code == 201, response.text
        return response.json()["document"]["latest"]["id"]

    def grant(revisions, bound=assignment):
        return client.post(
            f"/api/v1/projects/{project}/tokens",
            headers={**headers, **_idem()},
            json={"name": "reader", "assignment_id": bound, "scopes": ["assignment:read"],
                  "document_revision_ids": revisions},
        )

    first = upload(project, "guide", "initial text")
    upload(project, "private", "unrelated text")
    foreign = upload(other, "guide", "other project")
    assert client.get(detail, headers=_auth(raw)).json()["assignment"]["context_documents"] == []
    options = client.get(f"/api/v1/projects/{project}/token-options")
    assert options.status_code == 200, options.text
    assert options.json()["assignments"][0]["id"] == assignment
    assert first in options.text and foreign not in options.text
    assert "initial text" not in options.text
    assert grant([first, foreign]).status_code == 422
    assert grant([first], None).status_code == 422
    granted = grant([first])
    assert granted.status_code == 201, granted.text
    second = upload(project, "guide", "replacement text")
    assert grant([first, second]).status_code == 422
    result = client.get(detail, headers=_auth(granted.json()["raw_token"]))
    docs = result.json()["assignment"]["context_documents"]
    assert [d["key"] for d in docs] == ["guide"]
    assert docs[0]["latest_revision"]["id"] == first
    assert docs[0]["latest_revision"]["content"] == "initial text"
    assert second not in result.text and "unrelated text" not in result.text


def test_preflight_validates_manifest_and_releases_only_lease(client, app, claimed_work, engine):
    import hashlib

    _, _, _, assignment, raw, claim = claimed_work
    path = f"/api/v1/harness/assignments/{assignment}/preflight"
    spec = claim["claim_spec_revision_id"]
    body = {"version": 2, "spec_revision_id": spec, "manifest_sha256": "0" * 64}
    mismatch = client.post(path, headers={**_auth(raw), **_idem()}, json=body)
    assert mismatch.status_code == 409, mismatch.text
    assert mismatch.json()["reason_code"] == "manifest_mismatch"
    sha = hashlib.sha256(b"harness spec").hexdigest()
    body["manifest_sha256"] = hashlib.sha256(f"{spec}:{sha}".encode()).hexdigest()
    headers = {**_auth(raw), **_idem()}
    result = client.post(path, headers=headers, json=body)
    assert result.status_code == 200, result.text
    assert result.json()["assignment"]["status"] == "open"
    assert result.json()["assignment"]["version"] == 3
    assert client.post(path, headers=headers, json=body).json() == result.json()
    assert _audit_actions(app, action="assignment.preflight") == 1
    assert _submit(client, raw, assignment, 3).status_code == 409
    with engine.connect() as conn:
        assert conn.scalar(text("select count(*) from submission")) == 0
        assert conn.scalar(text("select count(*) from evidence")) == 0
    assert _claim(client, raw, assignment, 3).status_code == 200

def _appoint_external(client, csrf, project):
    headers = {"X-CSRF-Token": csrf}
    result = client.post("/api/v1/colleagues", headers=headers, json={
        "name": "Coordinator", "handle": "coord", "kind": "external"})
    assert result.status_code == 201, result.text
    who = result.json()["colleague"]["participant_id"]
    path = "/api/v1/projects/" + project
    assert client.post(path+"/members", headers=headers, json={"participant_id":who,"role":"member"}).status_code == 201
    current = client.get(path).json()["project"]
    change = {"candidate":who, "previous":current["lead_id"], "version":current["lead_version"]}
    result = client.put(path+"/lead", headers=headers, json=change)
    assert result.status_code == 200, result.text
    assert client.put(path+"/lead", headers=headers, json=change).status_code == 409
    return who



def test_lead_race_and_removal(client):
    from concurrent.futures import ThreadPoolExecutor
    csrf, owner = _bootstrap(client)
    project = _create_project(client, csrf)["id"]
    path = "/api/v1/projects/"+project
    candidates = [_create_participant(client, csrf, handle=f"peer{i}", email=f"peer{i}@example.com") for i in range(2)]
    for pid in candidates:
        _add_member(client, csrf, project_id=project, participant_id=pid)
    barrier = threading.Barrier(2)
    headers = {"X-CSRF-Token":csrf}
    def send(pid):
        barrier.wait(timeout=10)
        return client.put(path+"/lead", headers=headers,
                          json={"previous":owner,"candidate":pid,"version":1}).status_code
    with ThreadPoolExecutor(2) as pool:
        assert sorted(pool.map(send,candidates)) == [200,409]
    now = client.get(path).json()["project"]
    assert now["lead_version"] == 2 and now["lead_id"] in candidates
    assert client.delete(path+"/members/"+now["lead_id"],headers=headers).status_code == 409
    assert client.get(path).json()["project"]["lead_id"] == now["lead_id"]
