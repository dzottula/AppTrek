"""Integration tests for ТЗ-02.1 package B (policy & acceptance).

Requires a real PostgreSQL (``APPTREK_IT=1``). Each test starts from an empty
database built with Alembic, matching the other integration suites.
"""

import datetime as dt
import pathlib
import uuid

import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text
from sqlalchemy.orm import Session

from app.config import Settings
from app.core.errors import DomainError
from app.main import create_app
from app.models.membership import Membership
from app.models.participant import Participant
from app.models.pipeline import OutboxEvent
from app.services import collab as collab_service
from app.services import tasks as task_service

BACKEND_DIR = pathlib.Path(__file__).resolve().parents[1]

pytestmark = pytest.mark.integration

OWNER_EMAIL = "owner@example.com"
OWNER_PASSWORD = "correct horse battery staple"
OWNER_HANDLE = "owner"
MEMBER_EMAIL = "reviewer@example.com"
MEMBER_PASSWORD = "another long password"
MEMBER_HANDLE = "reviewer"

TRUNCATE_TABLES = (
    "idempotency_key, job, outbox_event, instance_settings, "
    "audit_event, login_attempt, login_challenge, "
    "totp_backup_code, api_token, session, invitation, "
    "membership, human_account, ai_profile, task_vote, decision, proposal, "
    "message_revision, message, discussion, "
    "task_event, review_resolution, evidence, approval, review, "
    "submission, run, assignment, spec_revision, task, project_policy, "
    "repository_metadata, model_budget, model_run, "
    "colleague_revision, colleague, model_config, "
    "model_provider, participant, project"
)


@pytest.fixture(autouse=True)
def _clean_database(postgres_url: str):
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    command.upgrade(config, "head")
    engine = create_engine(postgres_url)
    try:
        with engine.begin() as connection:
            connection.execute(
                text(f"TRUNCATE TABLE {TRUNCATE_TABLES} RESTART IDENTITY CASCADE")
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
    client: TestClient, csrf: str, *, project_id: str, participant_id: str
) -> None:
    response = client.post(
        f"/api/v1/projects/{project_id}/members",
        json={"participant_id": participant_id, "role": "member"},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text


def _create_project(client: TestClient, csrf: str, slug: str = "alpha") -> dict:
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
    risk: str = "low",
    autonomy: str = "a1",
    formality: str = "l1",
) -> dict:
    response = client.post(
        f"/api/v1/projects/{project_id}/tasks",
        json={
            "title": "Task",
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


def _profile(
    client: TestClient,
    csrf: str,
    task_id: str,
    *,
    expected_version: int,
    reason: str | None = None,
    **fields,
):
    payload = {"expected_version": expected_version, **fields}
    if reason is not None:
        payload["reason"] = reason
    return client.post(
        f"/api/v1/tasks/{task_id}/profile",
        json=payload,
        headers={"X-CSRF-Token": csrf},
    )


def _task(client: TestClient, task_id: str) -> dict:
    response = client.get(f"/api/v1/tasks/{task_id}")
    assert response.status_code == 200, response.text
    return response.json()["task"]


def test_patch_cannot_change_profile_and_member_cannot_relax(client, app):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    task = _create_task(
        client, csrf, project_id=project["id"], risk="high", autonomy="a3"
    )
    participant_id = _create_participant(client, csrf)
    _add_member(
        client, csrf, project_id=project["id"], participant_id=participant_id
    )

    with TestClient(app) as member:
        member_csrf = _login(
            member, email=MEMBER_EMAIL, password=MEMBER_PASSWORD
        )
        # Content patch still accepts title, but profile fields are rejected.
        ok = member.patch(
            f"/api/v1/tasks/{task['id']}",
            json={"expected_version": 1, "title": "Renamed"},
            headers={"X-CSRF-Token": member_csrf},
        )
        assert ok.status_code == 200, ok.text
        rejected = member.patch(
            f"/api/v1/tasks/{task['id']}",
            json={"expected_version": 2, "risk": "low"},
            headers={"X-CSRF-Token": member_csrf},
        )
        assert rejected.status_code == 422, rejected.text
        relax = _profile(
            member,
            member_csrf,
            task["id"],
            expected_version=2,
            risk="low",
            reason="please",
        )
        assert relax.status_code == 403, relax.text
        assert relax.json()["reason_code"] == "insufficient_role"
        tighten = _profile(
            member, member_csrf, task["id"], expected_version=2, risk="critical"
        )
        assert tighten.status_code == 200, tighten.text
        assert tighten.json()["task"]["risk"] == "critical"

    assert owner_id


def test_owner_relax_requires_reason_and_is_journalled(client):
    csrf, _ = _bootstrap(client)
    project = _create_project(client, csrf)
    task = _create_task(
        client, csrf, project_id=project["id"], risk="high", autonomy="a3"
    )

    no_reason = _profile(
        client, csrf, task["id"], expected_version=1, risk="low"
    )
    assert no_reason.status_code == 422
    assert no_reason.json()["reason_code"] == "reason_required"

    relaxed = _profile(
        client,
        csrf,
        task["id"],
        expected_version=1,
        risk="low",
        autonomy="a1",
        reason="scope reduced after review",
    )
    assert relaxed.status_code == 200, relaxed.text
    assert relaxed.json()["task"]["risk"] == "low"
    assert relaxed.json()["task"]["autonomy"] == "a1"
    assert relaxed.json()["task"]["version"] == 2

    events = client.get(f"/api/v1/tasks/{task['id']}/events").json()["events"]
    assert [e["command"] for e in events][-1] == "profile"


def test_ai_cannot_relax_profile(postgres_url, client, engine):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    task = _create_task(
        client, csrf, project_id=project["id"], risk="high"
    )
    ai_id = uuid.uuid4()
    with engine.begin() as connection:
        connection.execute(
            text(
                "INSERT INTO participant "
                "(id, kind, handle, display_name, stopped, created_at, updated_at) "
                "VALUES (:id, 'ai', 'agent', 'Agent', false, now(), now())"
            ),
            {"id": ai_id},
        )
        connection.execute(
            text(
                "INSERT INTO membership "
                "(id, participant_id, scope_kind, scope_id, role, created_at) "
                "VALUES (:id, :participant_id, 'project', :project_id, "
                "'admin', now())"
            ),
            {
                "id": uuid.uuid4(),
                "participant_id": ai_id,
                "project_id": project["id"],
            },
        )
        connection.execute(
            text(
                "UPDATE task SET version = 1, risk = 'high' WHERE id = :id"
            ),
            {"id": task["id"]},
        )

    with Session(engine) as session:
        actor = session.get(Participant, ai_id)
        loaded = task_service.get_task_for_actor(
            session, actor=actor, task_id=uuid.UUID(task["id"])
        )[0]
        with pytest.raises(DomainError) as denied:
            task_service.change_profile(
                session,
                actor=actor,
                task_id=uuid.UUID(task["id"]),
                expected_version=loaded.version,
                changes={"risk": "low"},
                reason="ai wants less oversight",
                now=loaded.updated_at,
            )
        assert denied.value.reason_code == "insufficient_role"
        session.rollback()
    assert owner_id


def test_effective_autonomy_uses_policy_and_assignment_ceiling(client, engine):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    task = _create_task(
        client, csrf, project_id=project["id"], autonomy="a3"
    )
    assert _command(client, csrf, task["id"], "plan", 1).status_code == 200
    start = _command(
        client,
        csrf,
        task["id"],
        "start",
        2,
        assignee_participant_id=owner_id,
    )
    assert start.status_code == 200, start.text
    assert _task(client, task["id"])["effective_autonomy"] == "a3"

    with engine.begin() as connection:
        connection.execute(
            text(
                "INSERT INTO project_policy "
                "(id, project_id, version, rules, merge_policy, created_by) "
                "VALUES (:id, :project_id, 2, CAST(:rules AS jsonb), "
                "'assisted', :owner)"
            ),
            {
                "id": uuid.uuid4(),
                "project_id": project["id"],
                "rules": '{"max_autonomy": "a2"}',
                "owner": owner_id,
            },
        )
    assert _task(client, task["id"])["effective_autonomy"] == "a2"

    with engine.begin() as connection:
        connection.execute(
            text(
                "UPDATE assignment SET autonomy_ceiling = 'a1' "
                "WHERE task_id = :task_id AND released_at IS NULL"
            ),
            {"task_id": task["id"]},
        )
    assert _task(client, task["id"])["effective_autonomy"] == "a1"


DEFAULT_CRITERIA = [
    {
        "key": "unit-tests",
        "title": "Unit tests pass",
        "required": True,
        "evidence_kind": "manual",
    }
]


def _spec(
    client: TestClient,
    csrf: str,
    task_id: str,
    expected_version: int,
    criteria: list | None = DEFAULT_CRITERIA,
):
    return client.post(
        f"/api/v1/tasks/{task_id}/spec-revisions",
        json={
            "body": "spec body",
            "expected_version": expected_version,
            "criteria": criteria,
        },
        headers={"X-CSRF-Token": csrf},
    )


def _submission(client: TestClient, csrf: str, task_id: str, payload=None):
    return client.post(
        f"/api/v1/tasks/{task_id}/submissions",
        json={"summary": "implemented", "payload": payload or {}},
        headers={"X-CSRF-Token": csrf},
    )


def _evidence(client: TestClient, csrf: str, task_id: str, **extra):
    extra.setdefault("criterion", "unit-tests")
    extra.setdefault("status", "passed")
    return client.post(
        f"/api/v1/tasks/{task_id}/evidence",
        json={"kind": "test", "uri_or_text": "pytest: passed", **extra},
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


def _advance_to_review(
    client: TestClient,
    app,
    csrf: str,
    *,
    owner_id: str,
    project_id: str,
    risk: str = "high",
) -> tuple[str, str]:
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

    participant_id = _create_participant(client, csrf)
    _add_member(
        client, csrf, project_id=project_id, participant_id=participant_id
    )
    with TestClient(app) as reviewer:
        reviewer_csrf = _login(
            reviewer, email=MEMBER_EMAIL, password=MEMBER_PASSWORD
        )
        review = _review(
            reviewer, reviewer_csrf, task_id, submission_id
        )
        assert review.status_code == 201, review.text
    return task_id, submission_id


def test_submission_requires_executor_or_explicit_delegation(client, app):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    executor_id = _create_participant(client, csrf)
    _add_member(
        client, csrf, project_id=project["id"], participant_id=executor_id
    )
    outsider_id = _create_participant(
        client,
        csrf,
        handle="outsider",
        email="outsider@example.com",
        password="outsider long password",
    )
    _add_member(
        client, csrf, project_id=project["id"], participant_id=outsider_id
    )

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
            assignee_participant_id=executor_id,
        ).status_code
        == 200
    )
    assert _spec(client, csrf, task_id, 3).status_code == 201

    with TestClient(app) as outsider:
        outsider_csrf = _login(
            outsider, email="outsider@example.com", password="outsider long password"
        )
        denied = outsider.post(
            f"/api/v1/tasks/{task_id}/submissions",
            json={"summary": "not mine", "payload": {}},
            headers={"X-CSRF-Token": outsider_csrf},
        )
        assert denied.status_code == 403, denied.text
        assert denied.json()["reason_code"] == "not_executor"

    with TestClient(app) as executor:
        executor_csrf = _login(
            executor, email=MEMBER_EMAIL, password=MEMBER_PASSWORD
        )
        own = executor.post(
            f"/api/v1/tasks/{task_id}/submissions",
            json={"summary": "mine", "payload": {}},
            headers={"X-CSRF-Token": executor_csrf},
        )
        assert own.status_code == 201, own.text
        assert own.json()["submission"]["executor_participant_id"] == executor_id
        assert own.json()["submission"]["on_behalf_of"] is None

    missing_delegation = client.post(
        f"/api/v1/tasks/{task_id}/submissions",
        json={"summary": "delegated", "payload": {}},
        headers={"X-CSRF-Token": csrf},
    )
    assert missing_delegation.status_code == 422, missing_delegation.text
    assert missing_delegation.json()["reason_code"] == "on_behalf_of_required"

    delegated = client.post(
        f"/api/v1/tasks/{task_id}/submissions",
        json={
            "summary": "delegated",
            "payload": {},
            "on_behalf_of": executor_id,
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert delegated.status_code == 201, delegated.text
    body = delegated.json()["submission"]
    assert body["executor_participant_id"] == executor_id
    assert body["on_behalf_of"] == executor_id
    assert body["created_by"] == owner_id
    submission_id = body["id"]

    with TestClient(app) as executor:
        executor_csrf = _login(
            executor, email=MEMBER_EMAIL, password=MEMBER_PASSWORD
        )
        self_review = _review(
            executor, executor_csrf, task_id, submission_id
        )
        assert self_review.status_code == 403, self_review.text

    sender_review = _review(client, csrf, task_id, submission_id)
    assert sender_review.status_code == 403, sender_review.text

    with TestClient(app) as outsider:
        outsider_csrf = _login(
            outsider, email="outsider@example.com", password="outsider long password"
        )
        independent = _review(
            outsider, outsider_csrf, task_id, submission_id
        )
        assert independent.status_code == 201, independent.text


def test_blocking_review_must_be_resolved_before_acceptance(client, app):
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
    submission = _submission(client, csrf, task_id)
    assert submission.status_code == 201, submission.text
    submission_id = submission.json()["submission"]["id"]
    assert (
        _evidence(client, csrf, task_id, submission_id=submission_id).status_code
        == 201
    )

    first_id = _create_participant(client, csrf)
    _add_member(
        client, csrf, project_id=project["id"], participant_id=first_id
    )
    second_id = _create_participant(
        client,
        csrf,
        handle="second",
        email="second@example.com",
        password="second long password",
    )
    _add_member(
        client, csrf, project_id=project["id"], participant_id=second_id
    )

    with TestClient(app) as reviewer:
        reviewer_csrf = _login(
            reviewer, email=MEMBER_EMAIL, password=MEMBER_PASSWORD
        )
        blocking = _review(
            reviewer,
            reviewer_csrf,
            task_id,
            submission_id,
            verdict="request_changes",
        )
        assert blocking.status_code == 201, blocking.text
        blocking_id = blocking.json()["review"]["id"]
    with TestClient(app) as reviewer:
        reviewer_csrf = _login(
            reviewer, email="second@example.com", password="second long password"
        )
        approving = _review(
            reviewer, reviewer_csrf, task_id, submission_id
        )
        assert approving.status_code == 201, approving.text
        approving_id = approving.json()["review"]["id"]

    assert _command(client, csrf, task_id, "submit_review", 4).status_code == 200
    approval = client.post(
        f"/api/v1/tasks/{task_id}/approvals",
        json={"kind": "risk", "decision": "approve"},
        headers={"X-CSRF-Token": csrf},
    )
    assert approval.status_code == 201, approval.text

    blocked = _command(client, csrf, task_id, "approve", 5)
    assert blocked.status_code == 409, blocked.text
    assert blocked.json()["reason_code"] == "unresolved_review"

    with TestClient(app) as reviewer:
        reviewer_csrf = _login(
            reviewer, email=MEMBER_EMAIL, password=MEMBER_PASSWORD
        )
        denied = reviewer.post(
            f"/api/v1/tasks/{task_id}/reviews/{blocking_id}/resolve",
            json={"comment": "done"},
            headers={"X-CSRF-Token": reviewer_csrf},
        )
        assert denied.status_code == 403, denied.text

    invalid = client.post(
        f"/api/v1/tasks/{task_id}/reviews/{approving_id}/resolve",
        json={"comment": "not blocking"},
        headers={"X-CSRF-Token": csrf},
    )
    assert invalid.status_code == 409, invalid.text
    assert invalid.json()["reason_code"] == "invalid_resolution"

    resolved = client.post(
        f"/api/v1/tasks/{task_id}/reviews/{blocking_id}/resolve",
        json={"comment": "addressed in follow-up"},
        headers={"X-CSRF-Token": csrf},
    )
    assert resolved.status_code == 201, resolved.text
    twice = client.post(
        f"/api/v1/tasks/{task_id}/reviews/{blocking_id}/resolve",
        json={"comment": "again"},
        headers={"X-CSRF-Token": csrf},
    )
    assert twice.status_code == 409, twice.text
    assert twice.json()["reason_code"] == "already_resolved"

    approved = _command(client, csrf, task_id, "approve", 5)
    assert approved.status_code == 200, approved.text
    assert approved.json()["task"]["state"] == "done"


def test_evidence_must_match_submission_criterion_and_status(client):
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
    criteria = {"criteria": ["unit-tests"]}
    first = _submission(client, csrf, task_id, payload=criteria)
    assert first.status_code == 201, first.text
    first_id = first.json()["submission"]["id"]

    missing = _command(client, csrf, task_id, "submit_review", 4)
    assert missing.status_code == 409, missing.text
    assert missing.json()["reason_code"] == "evidence_required"

    failed = _evidence(
        client,
        csrf,
        task_id,
        submission_id=first_id,
        criterion="unit-tests",
        status="failed",
    )
    assert failed.status_code == 201, failed.text
    blocked = _command(client, csrf, task_id, "submit_review", 4)
    assert blocked.status_code == 409, blocked.text
    assert blocked.json()["reason_code"] == "evidence_failed"

    second = _submission(client, csrf, task_id, payload=criteria)
    assert second.status_code == 201, second.text
    second_id = second.json()["submission"]["id"]
    passed_old = _evidence(
        client,
        csrf,
        task_id,
        submission_id=first_id,
        criterion="unit-tests",
        status="passed",
    )
    assert passed_old.status_code == 201, passed_old.text
    stale = _command(client, csrf, task_id, "submit_review", 4)
    assert stale.status_code == 409, stale.text
    assert stale.json()["reason_code"] == "evidence_stale"

    passed_new = _evidence(
        client,
        csrf,
        task_id,
        submission_id=second_id,
        criterion="unit-tests",
        status="passed",
        source_kind="command",
        source_ref="pytest -q",
    )
    assert passed_new.status_code == 201, passed_new.text
    assert passed_new.json()["evidence"]["status"] == "passed"
    ok = _command(client, csrf, task_id, "submit_review", 4)
    assert ok.status_code == 200, ok.text
    assert ok.json()["task"]["state"] == "in_review"


def _ready_task(client: TestClient):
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
    return csrf, owner_id, task_id


def test_spec_without_criteria_requires_explicit_owner_confirmation(client):
    csrf, _owner_id, task_id = _ready_task(client)
    assert _spec(client, csrf, task_id, 3, criteria=None).status_code == 201
    submission = _submission(client, csrf, task_id)
    assert submission.status_code == 201, submission.text
    submission_id = submission.json()["submission"]["id"]
    assert (
        _evidence(client, csrf, task_id, submission_id=submission_id).status_code
        == 201
    )
    blocked = _command(client, csrf, task_id, "submit_review", 4)
    assert blocked.status_code == 412, blocked.text
    assert blocked.json()["reason_code"] == "criteria_missing"


def test_submission_criteria_cannot_widen_approved_set(client):
    csrf, _owner_id, task_id = _ready_task(client)
    assert _spec(client, csrf, task_id, 3).status_code == 201
    mismatch = _submission(
        client, csrf, task_id, payload={"criteria": ["everything"]}
    )
    assert mismatch.status_code == 422, mismatch.text
    assert mismatch.json()["reason_code"] == "criteria_mismatch"


def test_evidence_resolution_supersedes_and_unblocks_review(client):
    csrf, _owner_id, task_id = _ready_task(client)
    assert _spec(client, csrf, task_id, 3).status_code == 201
    submission = _submission(client, csrf, task_id)
    assert submission.status_code == 201, submission.text
    submission_id = submission.json()["submission"]["id"]
    failed = _evidence(
        client, csrf, task_id, submission_id=submission_id, status="failed"
    )
    assert failed.status_code == 201, failed.text
    evidence_id = failed.json()["evidence"]["id"]
    resolve = client.post(
        f"/api/v1/tasks/{task_id}/evidence/{evidence_id}/resolve",
        json={"status": "passed", "reason": "flake cleared on rerun"},
        headers={"X-CSRF-Token": csrf},
    )
    assert resolve.status_code == 201, resolve.text
    resolved = resolve.json()["evidence"]
    assert resolved["supersedes_id"] == evidence_id
    assert resolved["status"] == "passed"
    ok = _command(client, csrf, task_id, "submit_review", 4)
    assert ok.status_code == 200, ok.text


def test_sse_cursor_outside_window_requires_resync(client, app, engine):
    _bootstrap(client)
    with Session(engine) as db:
        for index in range(3):
            db.add(
                OutboxEvent(
                    aggregate_type="test",
                    aggregate_id=str(index),
                    event_type="test",
                )
            )
        db.commit()
    app.state.settings.sse_resync_max_lag = 0
    stale = client.get(
        "/api/v1/events/stream", headers={"Last-Event-ID": "0"}
    )
    assert stale.status_code == 409, stale.text
    assert stale.json()["reason_code"] == "resync_required"
    ahead = client.get(
        "/api/v1/events/stream", headers={"Last-Event-ID": "999999"}
    )
    assert ahead.status_code == 409, ahead.text
    assert ahead.json()["reason_code"] == "resync_required"


def test_approval_is_bound_to_current_profile(client, app):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    task_id, submission_id = _advance_to_review(
        client, app, csrf, owner_id=owner_id, project_id=project["id"]
    )

    approval = client.post(
        f"/api/v1/tasks/{task_id}/approvals",
        json={"kind": "risk", "decision": "approve"},
        headers={"X-CSRF-Token": csrf},
    )
    assert approval.status_code == 201, approval.text
    snapshot = approval.json()["approval"]["subject_snapshot"]
    assert snapshot["spec_revision_id"]
    assert snapshot["submission_id"] == submission_id
    assert approval.json()["approval"]["subject_kind"] == "task_profile"

    tightened = _profile(
        client, csrf, task_id, expected_version=5, risk="critical"
    )
    assert tightened.status_code == 200, tightened.text
    assert tightened.json()["task"]["version"] == 6

    stale = _command(client, csrf, task_id, "approve", 6)
    assert stale.status_code == 409, stale.text
    assert stale.json()["reason_code"] == "needs_human_approval"

    fresh = client.post(
        f"/api/v1/tasks/{task_id}/approvals",
        json={"kind": "risk", "decision": "approve"},
        headers={"X-CSRF-Token": csrf},
    )
    assert fresh.status_code == 201, fresh.text
    approved = _command(client, csrf, task_id, "approve", 6)
    assert approved.status_code == 200, approved.text
    assert approved.json()["task"]["state"] == "done"


def test_approval_is_invalidated_by_policy_version(client, app, engine):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    task_id, _ = _advance_to_review(
        client, app, csrf, owner_id=owner_id, project_id=project["id"]
    )
    approval = client.post(
        f"/api/v1/tasks/{task_id}/approvals",
        json={"kind": "risk", "decision": "approve"},
        headers={"X-CSRF-Token": csrf},
    )
    assert approval.status_code == 201, approval.text

    with engine.begin() as connection:
        connection.execute(
            text(
                "INSERT INTO project_policy "
                "(id, project_id, version, rules, merge_policy, created_by) "
                "VALUES (:id, :project_id, 2, CAST('{}' AS jsonb), "
                "'assisted', :owner)"
            ),
            {
                "id": uuid.uuid4(),
                "project_id": project["id"],
                "owner": owner_id,
            },
        )

    stale = _command(client, csrf, task_id, "approve", 5)
    assert stale.status_code == 409, stale.text
    assert stale.json()["reason_code"] == "needs_human_approval"


def test_message_edit_is_author_only_and_moderation_is_attributed(client, app):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    member_id = _create_participant(client, csrf)
    _add_member(
        client, csrf, project_id=project["id"], participant_id=member_id
    )

    discussion = client.post(
        f"/api/v1/projects/{project['id']}/discussions",
        json={"title": "Design"},
        headers={"X-CSRF-Token": csrf},
    )
    assert discussion.status_code == 201, discussion.text
    discussion_id = discussion.json()["discussion"]["id"]
    created = client.post(
        f"/api/v1/discussions/{discussion_id}/messages",
        json={"expected_version": 1, "body": "original"},
        headers={"X-CSRF-Token": csrf},
    )
    assert created.status_code == 201, created.text
    message_id = created.json()["message"]["id"]

    with TestClient(app) as member:
        member_csrf = _login(member, email=MEMBER_EMAIL, password=MEMBER_PASSWORD)
        denied_edit = member.patch(
            f"/api/v1/messages/{message_id}",
            json={"expected_revision": 1, "body": "tampered"},
            headers={"X-CSRF-Token": member_csrf},
        )
        assert denied_edit.status_code == 403, denied_edit.text
        assert denied_edit.json()["reason_code"] == "not_message_author"

        denied_moderation = member.post(
            f"/api/v1/messages/{message_id}/moderate",
            json={"reason": "trying", "hidden": True},
            headers={"X-CSRF-Token": member_csrf},
        )
        assert denied_moderation.status_code == 403, denied_moderation.text
        assert denied_moderation.json()["reason_code"] == "insufficient_role"

    moderated = client.post(
        f"/api/v1/messages/{message_id}/moderate",
        json={"reason": "abusive content", "hidden": True},
        headers={"X-CSRF-Token": csrf},
    )
    assert moderated.status_code == 200, moderated.text
    body = moderated.json()["message"]
    assert body["hidden"] is True
    assert body["moderated_by"] == owner_id
    assert body["moderation_reason"] == "abusive content"
    assert body["body"] == "original"


def test_proposal_decision_requires_admin_and_stops_block_ai(client, app, engine):
    csrf, _owner = _bootstrap(client)
    project = _create_project(client, csrf)
    member_id = _create_participant(client, csrf)
    _add_member(
        client, csrf, project_id=project["id"], participant_id=member_id
    )

    discussion = client.post(
        f"/api/v1/projects/{project['id']}/discussions",
        json={"title": "Decisions"},
        headers={"X-CSRF-Token": csrf},
    )
    assert discussion.status_code == 201, discussion.text
    discussion_id = discussion.json()["discussion"]["id"]

    def _proposal(title: str) -> str:
        created = client.post(
            f"/api/v1/discussions/{discussion_id}/proposals",
            json={"title": title, "body": "details"},
            headers={"X-CSRF-Token": csrf},
        )
        assert created.status_code == 201, created.text
        return created.json()["proposal"]["id"]

    first = _proposal("Use PostgreSQL")
    with TestClient(app) as member:
        member_csrf = _login(member, email=MEMBER_EMAIL, password=MEMBER_PASSWORD)
        denied = member.post(
            f"/api/v1/proposals/{first}/decisions",
            json={"decision": "accept", "rationale": "member vote"},
            headers={"X-CSRF-Token": member_csrf},
        )
        assert denied.status_code == 403, denied.text
        assert denied.json()["reason_code"] == "insufficient_role"

    owner_decision = client.post(
        f"/api/v1/proposals/{first}/decisions",
        json={"decision": "accept", "rationale": "owner agrees"},
        headers={"X-CSRF-Token": csrf},
    )
    assert owner_decision.status_code == 201, owner_decision.text

    second = _proposal("Stop-safe decisions")
    ai_id = uuid.uuid4()
    with Session(engine) as db:
        ai = Participant(
            id=ai_id,
            kind="ai",
            handle="ai-bot",
            display_name="AI Bot",
            stopped=False,
        )
        db.add(ai)
        db.flush()
        db.add(
            Membership(
                id=uuid.uuid4(),
                participant_id=ai_id,
                scope_kind="project",
                scope_id=uuid.UUID(project["id"]),
                role="admin",
            )
        )
        db.commit()

    with engine.begin() as connection:
        connection.execute(
            text("UPDATE project SET stopped = true WHERE id = :id"),
            {"id": uuid.UUID(project["id"])},
        )

    with Session(engine) as db:
        with pytest.raises(DomainError) as blocked:
            collab_service.decide_proposal(
                db,
                actor_id=ai_id,
                proposal_id=uuid.UUID(second),
                decision="accept",
                rationale="machine decision",
                now=dt.datetime.now(dt.timezone.utc),
            )
    assert blocked.value.reason_code == "stopped_project"

    human_while_stopped = client.post(
        f"/api/v1/proposals/{second}/decisions",
        json={"decision": "reject", "rationale": "people still vote"},
        headers={"X-CSRF-Token": csrf},
    )
    assert human_while_stopped.status_code == 201, human_while_stopped.text


def test_unknown_policy_action_fails_closed(client):
    csrf, _ = _bootstrap(client)
    project = _create_project(client, csrf)
    task = _create_task(client, csrf, project_id=project["id"])
    decision = client.get(
        f"/api/v1/tasks/{task['id']}/policy-decisions",
        params={"action": "totally_unknown"},
    )
    assert decision.status_code == 200, decision.text
    assert decision.json()["decision"] == "deny"
    assert decision.json()["reason_code"] == "unknown_action"
