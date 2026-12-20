"""Integration tests for the project domain (ТЗ-02 stage B).

Covers the Kanban lifecycle, optimistic locking/concurrency, the computed
policy engine, review independence, human risk approval, append-only history
and project isolation. Requires a real PostgreSQL (``APPTREK_IT=1``).
"""

import json
import pathlib
import threading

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
    risk: str = "low",
    autonomy: str = "a1",
    formality: str = "l1",
    title: str = "Task",
) -> dict:
    response = client.post(
        f"/api/v1/projects/{project_id}/tasks",
        json={
            "title": title,
            "risk": risk,
            "autonomy": autonomy,
            "formality": formality,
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


DEFAULT_CRITERIA = [
    {
        "key": "unit-tests",
        "title": "Unit tests pass",
        "required": True,
        "evidence_kind": "manual",
    }
]


def _spec(
    client: TestClient, csrf: str, task_id: str, expected_version: int
):
    return client.post(
        f"/api/v1/tasks/{task_id}/spec-revisions",
        json={
            "body": "spec body",
            "expected_version": expected_version,
            "criteria": DEFAULT_CRITERIA,
        },
        headers={"X-CSRF-Token": csrf},
    )


def _submission(client: TestClient, csrf: str, task_id: str):
    return client.post(
        f"/api/v1/tasks/{task_id}/submissions",
        json={"summary": "implemented", "payload": {"files": ["a.py"]}},
        headers={"X-CSRF-Token": csrf},
    )


def _evidence(
    client: TestClient, csrf: str, task_id: str, submission_id: str | None = None
):
    return client.post(
        f"/api/v1/tasks/{task_id}/evidence",
        json={
            "kind": "test",
            "uri_or_text": "pytest: passed",
            "criterion": "unit-tests",
            "status": "passed",
            "submission_id": submission_id,
        },
        headers={"X-CSRF-Token": csrf},
    )


def _review(
    client: TestClient,
    csrf: str,
    task_id: str,
    submission_id: str,
    *,
    verdict: str = "approve",
):
    return client.post(
        f"/api/v1/tasks/{task_id}/reviews",
        json={"submission_id": submission_id, "verdict": verdict},
        headers={"X-CSRF-Token": csrf},
    )


def _approval(
    client: TestClient,
    csrf: str,
    task_id: str,
    *,
    kind: str = "risk",
    decision: str = "approve",
):
    return client.post(
        f"/api/v1/tasks/{task_id}/approvals",
        json={"kind": kind, "decision": decision},
        headers={"X-CSRF-Token": csrf},
    )


def _complete_to_done(
    app,
    client: TestClient,
    csrf: str,
    *,
    project_id: str,
    owner_id: str,
    risk: str = "low",
    human_approval: bool = False,
) -> dict:
    task = _create_task(client, csrf, project_id=project_id, risk=risk)
    task_id = task["id"]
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
    submission = _submission(client, csrf, task_id)
    assert submission.status_code == 201, submission.text
    submission_id = submission.json()["submission"]["id"]
    assert (
        _evidence(client, csrf, task_id, submission_id=submission_id).status_code
        == 201
    )
    assert _command(client, csrf, task_id, "submit_review", 4).status_code == 200

    reviewer_id = _create_participant(client, csrf)
    _add_member(
        client, csrf, project_id=project_id, participant_id=reviewer_id
    )
    with TestClient(app) as reviewer:
        reviewer_csrf = _login(
            reviewer, email=MEMBER_EMAIL, password=MEMBER_PASSWORD
        )
        review = _review(
            reviewer, reviewer_csrf, task_id, submission_id
        )
        assert review.status_code == 201, review.text

    if human_approval:
        assert _approval(client, csrf, task_id).status_code == 201
    approve = _command(client, csrf, task_id, "approve", 5)
    assert approve.status_code == 200, approve.text
    return {
        "task_id": task_id,
        "submission_id": submission_id,
        "task": approve.json()["task"],
    }


def test_full_l1_cycle_and_task_event_journal(client, app):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    task = _create_task(client, csrf, project_id=project["id"])
    task_id = task["id"]
    assert task["state"] == "idea"
    assert task["version"] == 1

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
    submission = _submission(client, csrf, task_id)
    assert submission.status_code == 201, submission.text
    submission_id = submission.json()["submission"]["id"]
    assert (
        _evidence(client, csrf, task_id, submission_id=submission_id).status_code
        == 201
    )
    assert _command(client, csrf, task_id, "submit_review", 4).status_code == 200

    reviewer_id = _create_participant(client, csrf)
    _add_member(
        client, csrf, project_id=project["id"], participant_id=reviewer_id
    )
    with TestClient(app) as reviewer:
        reviewer_csrf = _login(
            reviewer, email=MEMBER_EMAIL, password=MEMBER_PASSWORD
        )
        review = _review(reviewer, reviewer_csrf, task_id, submission_id)
        assert review.status_code == 201, review.text

    done = _command(client, csrf, task_id, "approve", 5)
    assert done.status_code == 200, done.text
    assert done.json()["task"]["state"] == "done"
    assert done.json()["task"]["version"] == 6

    events = client.get(f"/api/v1/tasks/{task_id}/events").json()["events"]
    assert [e["command"] for e in events] == [
        "create",
        "plan",
        "start",
        "spec_revision",
        "submission",
        "evidence",
        "submit_review",
        "review",
        "approve",
    ]
    assert events[0]["from_state"] is None
    assert events[0]["to_state"] == "idea"
    transitions = [
        (e["from_state"], e["to_state"])
        for e in events
        if e["command"] in {"plan", "start", "submit_review", "approve"}
    ]
    assert transitions == [
        ("idea", "planned"),
        ("planned", "in_progress"),
        ("in_progress", "in_review"),
        ("in_review", "done"),
    ]


def test_stale_version_is_rejected(client):
    csrf, _ = _bootstrap(client)
    project = _create_project(client, csrf)
    task = _create_task(client, csrf, project_id=project["id"])
    task_id = task["id"]
    assert _command(client, csrf, task_id, "plan", 1).status_code == 200
    stale = _command(client, csrf, task_id, "plan", 1)
    assert stale.status_code == 409
    assert stale.json()["reason_code"] == "stale_version"


def test_concurrent_start_yields_single_assignment(client, app, engine):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    task = _create_task(client, csrf, project_id=project["id"])
    task_id = task["id"]
    assert _command(client, csrf, task_id, "plan", 1).status_code == 200

    barrier = threading.Barrier(2)
    results: list = []

    def start_with(new_client: TestClient, new_csrf: str) -> None:
        barrier.wait()
        response = _command(
            new_client,
            new_csrf,
            task_id,
            "start",
            2,
            assignee_participant_id=owner_id,
        )
        results.append(response)

    with TestClient(app) as first, TestClient(app) as second:
        first_csrf = _login(first, email=OWNER_EMAIL, password=OWNER_PASSWORD)
        second_csrf = _login(second, email=OWNER_EMAIL, password=OWNER_PASSWORD)
        threads = [
            threading.Thread(target=start_with, args=(first, first_csrf)),
            threading.Thread(target=start_with, args=(second, second_csrf)),
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()

    statuses = sorted(r.status_code for r in results)
    assert statuses == [200, 409]
    rejected = next(r for r in results if r.status_code == 409)
    assert rejected.json()["reason_code"] == "stale_version"

    with engine.connect() as connection:
        active = connection.execute(
            text(
                "SELECT count(*) FROM assignment "
                "WHERE task_id = :task_id AND released_at IS NULL"
            ),
            {"task_id": task_id},
        ).scalar()
        assignees = connection.execute(
            text("SELECT count(*) FROM task WHERE id = :task_id "
                 "AND assignee_participant_id IS NOT NULL"),
            {"task_id": task_id},
        ).scalar()
    assert active == 1
    assert assignees == 1


def test_self_review_forbidden_and_approve_requires_independence(client, app):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    task = _create_task(client, csrf, project_id=project["id"])
    task_id = task["id"]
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
    submission_id = _submission(client, csrf, task_id).json()["submission"]["id"]
    assert (
        _evidence(client, csrf, task_id, submission_id=submission_id).status_code
        == 201
    )

    self_review = _review(client, csrf, task_id, submission_id)
    assert self_review.status_code == 403
    assert self_review.json()["reason_code"] == "policy_denied"

    assert _command(client, csrf, task_id, "submit_review", 4).status_code == 200
    premature = _command(client, csrf, task_id, "approve", 5)
    assert premature.status_code == 409
    assert premature.json()["reason_code"] == "invalid_transition"

    reviewer_id = _create_participant(client, csrf)
    _add_member(
        client, csrf, project_id=project["id"], participant_id=reviewer_id
    )
    with TestClient(app) as reviewer:
        reviewer_csrf = _login(
            reviewer, email=MEMBER_EMAIL, password=MEMBER_PASSWORD
        )
        assert (
            _review(reviewer, reviewer_csrf, task_id, submission_id).status_code
            == 201
        )
    approved = _command(client, csrf, task_id, "approve", 5)
    assert approved.status_code == 200, approved.text


def test_high_risk_needs_human_approval_and_outsider_cannot_bypass(client, app):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    task = _create_task(
        client, csrf, project_id=project["id"], risk="high"
    )
    task_id = task["id"]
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
    submission_id = _submission(client, csrf, task_id).json()["submission"]["id"]
    assert (
        _evidence(client, csrf, task_id, submission_id=submission_id).status_code
        == 201
    )

    reviewer_id = _create_participant(client, csrf)
    _add_member(
        client, csrf, project_id=project["id"], participant_id=reviewer_id
    )
    with TestClient(app) as reviewer:
        reviewer_csrf = _login(
            reviewer, email=MEMBER_EMAIL, password=MEMBER_PASSWORD
        )
        assert (
            _review(reviewer, reviewer_csrf, task_id, submission_id).status_code
            == 201
        )
    assert _command(client, csrf, task_id, "submit_review", 4).status_code == 200

    needs = _command(client, csrf, task_id, "approve", 5)
    assert needs.status_code == 409
    assert needs.json()["reason_code"] == "needs_human_approval"

    outsider_id = _create_participant(
        client,
        csrf,
        handle="outsider",
        email="outsider@example.com",
        password="outsider long password",
    )
    with TestClient(app) as outsider:
        outsider_csrf = _login(
            outsider, email="outsider@example.com", password="outsider long password"
        )
        assert outsider_id
        assert _approval(outsider, outsider_csrf, task_id).status_code == 404
        assert (
            _command(outsider, outsider_csrf, task_id, "approve", 5).status_code
            == 404
        )

    assert _approval(client, csrf, task_id).status_code == 201
    approved = _command(client, csrf, task_id, "approve", 5)
    assert approved.status_code == 200, approved.text
    assert approved.json()["task"]["state"] == "done"


def test_l2_and_git_are_not_feasible_and_deny_is_distinct(client, app, engine):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    l2_task = _create_task(
        client, csrf, project_id=project["id"], formality="l2"
    )
    plan = _command(client, csrf, l2_task["id"], "plan", 1)
    assert plan.status_code == 409
    assert plan.json()["reason_code"] == "not_feasible"

    decision = client.get(
        f"/api/v1/tasks/{l2_task['id']}/policy-decisions",
        params={"action": "plan"},
    )
    assert decision.status_code == 200
    assert decision.json()["decision"] == "deny"
    assert decision.json()["reason_code"] == "not_feasible"

    git = client.get(
        f"/api/v1/tasks/{l2_task['id']}/policy-decisions",
        params={"action": "git_merge"},
    )
    assert git.json()["decision"] == "deny"
    assert git.json()["reason_code"] == "not_feasible"

    # A project policy can explicitly deny an otherwise feasible completion; an
    # approval cannot bypass a hard deny.
    task = _create_task(client, csrf, project_id=project["id"])
    task_id = task["id"]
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
    submission_id = _submission(client, csrf, task_id).json()["submission"]["id"]
    assert (
        _evidence(client, csrf, task_id, submission_id=submission_id).status_code
        == 201
    )
    reviewer_id = _create_participant(client, csrf)
    _add_member(client, csrf, project_id=project["id"], participant_id=reviewer_id)
    with TestClient(app) as reviewer:
        reviewer_csrf = _login(
            reviewer, email=MEMBER_EMAIL, password=MEMBER_PASSWORD
        )
        assert (
            _review(reviewer, reviewer_csrf, task_id, submission_id).status_code
            == 201
        )
    assert _command(client, csrf, task_id, "submit_review", 4).status_code == 200

    with engine.begin() as connection:
        connection.execute(
            text(
                "INSERT INTO project_policy "
                "(id, project_id, version, rules, merge_policy, created_by) "
                "SELECT :id, :project_id, 2, CAST(:rules AS jsonb), "
                "'assisted', owner_participant_id FROM project "
                "WHERE id = :project_id"
            ),
            {
                "id": "00000000-0000-0000-0000-000000000001",
                "project_id": project["id"],
                "rules": json.dumps({"low": {"a1": "deny"}}),
            },
        )
    denied = _command(client, csrf, task_id, "approve", 5)
    assert denied.status_code == 403
    assert denied.json()["reason_code"] == "policy_denied"


def test_append_only_history_and_spec_revision_invalidation(client, app, engine):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    completed = _complete_to_done(
        app,
        client,
        csrf,
        project_id=project["id"],
        owner_id=owner_id,
        risk="high",
        human_approval=True,
    )
    task_id = completed["task_id"]
    assert completed["task"]["state"] == "done"
    version = completed["task"]["version"]

    with pytest.raises(Exception) as update_error:
        with engine.begin() as connection:
            connection.execute(
                text("UPDATE task_event SET command = 'tampered'")
            )
    assert "append-only" in str(update_error.value).lower()

    with pytest.raises(Exception) as delete_error:
        with engine.begin() as connection:
            connection.execute(text("DELETE FROM spec_revision"))
    assert "append-only" in str(delete_error.value).lower()

    with engine.connect() as connection:
        before = connection.execute(
            text(
                "SELECT count(*) FROM approval "
                "WHERE task_id = :task_id AND invalidated_at IS NULL"
            ),
            {"task_id": task_id},
        ).scalar()
    assert before == 1

    revision = _spec(client, csrf, task_id, version)
    assert revision.status_code == 201, revision.text
    task = client.get(f"/api/v1/tasks/{task_id}").json()["task"]
    assert task["state"] == "in_progress"
    assert task["version"] == version + 1

    with engine.connect() as connection:
        invalidated = connection.execute(
            text(
                "SELECT count(*) FROM approval "
                "WHERE task_id = :task_id AND invalidated_at IS NOT NULL"
            ),
            {"task_id": task_id},
        ).scalar()
    assert invalidated == 1


def test_project_isolation_and_instance_admin_without_membership(
    client, app, engine
):
    csrf, _ = _bootstrap(client)
    project = _create_project(client, csrf)
    task = _create_task(client, csrf, project_id=project["id"])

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
        assert outsider.get(f"/api/v1/projects/{project['id']}").status_code == 404
        assert outsider.get(f"/api/v1/tasks/{task['id']}").status_code == 404
        assert (
            outsider.get(f"/api/v1/projects/{project['id']}/tasks").status_code
            == 404
        )
        assert (
            outsider.get(
                f"/api/v1/tasks/{task['id']}/policy-decisions",
                params={"action": "plan"},
            ).status_code
            == 404
        )
        listed = outsider.get("/api/v1/projects").json()["projects"]
        assert listed == []


def test_patch_rejects_state_and_requires_expected_version(client):
    csrf, _ = _bootstrap(client)
    project = _create_project(client, csrf)
    task = _create_task(client, csrf, project_id=project["id"])

    state_change = client.patch(
        f"/api/v1/tasks/{task['id']}",
        json={"state": "done", "expected_version": 1},
        headers={"X-CSRF-Token": csrf},
    )
    assert state_change.status_code == 422

    missing_version = client.patch(
        f"/api/v1/tasks/{task['id']}",
        json={"title": "new title"},
        headers={"X-CSRF-Token": csrf},
    )
    assert missing_version.status_code == 422

    renamed = client.patch(
        f"/api/v1/tasks/{task['id']}",
        json={"title": "new title", "expected_version": 1},
        headers={"X-CSRF-Token": csrf},
    )
    assert renamed.status_code == 200, renamed.text
    assert renamed.json()["task"]["title"] == "new title"
    assert renamed.json()["task"]["version"] == 2


def test_project_creation_sets_owner_membership_and_policy(client, engine):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    assert project["owner_participant_id"] == owner_id
    assert project["status"] == "active"
    assert project["version"] == 1

    fetched = client.get(f"/api/v1/projects/{project['id']}")
    assert fetched.status_code == 200
    assert fetched.json()["project"]["role"] == "owner"

    with engine.connect() as connection:
        policy = connection.execute(
            text(
                "SELECT version, merge_policy, rules FROM project_policy "
                "WHERE project_id = :pid"
            ),
            {"pid": project["id"]},
        ).one()
        membership_role = connection.execute(
            text(
                "SELECT role FROM membership "
                "WHERE participant_id = :pid AND scope_id = :project_id "
                "AND scope_kind = 'project'"
            ),
            {"pid": owner_id, "project_id": project["id"]},
        ).scalar()
    assert policy.version == 1
    assert policy.merge_policy == "assisted"
    assert policy.rules["high"]["a0"] == "ask"
    assert membership_role == "owner"
