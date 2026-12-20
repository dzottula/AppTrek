"""Integration tests for collaboration and stop switches (ТЗ-02 stage C1).

Covers discussions, append-only message revisions, proposals/decisions, Pulse
votes, the installation/project/participant stop switches (availability in the
policy engine), membership isolation, append-only triggers and audit logging.
Requires a real PostgreSQL (``APPTREK_IT=1``).
"""

import datetime as dt
import json
import pathlib
import threading
import time
import uuid

import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text
from sqlalchemy.orm import Session

from app.config import Settings
from app.main import create_app
from app.models.participant import Participant
from app.policy.engine import _availability
from app.security.tokens import hash_token
from app.services import admin as admin_service

BACKEND_DIR = pathlib.Path(__file__).resolve().parents[1]

pytestmark = pytest.mark.integration

OWNER_EMAIL = "owner@example.com"
OWNER_PASSWORD = "correct horse battery staple"
OWNER_HANDLE = "owner"
OTHER_EMAIL = "other@example.com"
OTHER_PASSWORD = "another long password"
OTHER_HANDLE = "other"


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
    handle: str = OTHER_HANDLE,
    email: str = OTHER_EMAIL,
    password: str = OTHER_PASSWORD,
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


def _create_task(
    client: TestClient, csrf: str, *, project_id: str, title: str = "Task"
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


def _create_discussion(
    client: TestClient,
    csrf: str,
    *,
    project_id: str,
    task_id: str | None = None,
) -> dict:
    response = client.post(
        f"/api/v1/projects/{project_id}/discussions",
        json={"title": "Design", "task_id": task_id},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["discussion"]


def _post_message(
    client: TestClient,
    csrf: str,
    discussion_id: str,
    *,
    expected_version: int,
    body: str = "hello",
):
    return client.post(
        f"/api/v1/discussions/{discussion_id}/messages",
        json={"expected_version": expected_version, "body": body},
        headers={"X-CSRF-Token": csrf},
    )


def _stop(client: TestClient, csrf: str, *, scope: str, target_id: str | None = None):
    payload = {"scope": scope, "reason": "maintenance"}
    if target_id is not None:
        payload["id"] = target_id
    return client.post(
        "/api/v1/admin/stop",
        json=payload,
        headers={"X-CSRF-Token": csrf},
    )


def _resume(
    client: TestClient, csrf: str, *, scope: str, target_id: str | None = None
):
    payload = {"scope": scope}
    if target_id is not None:
        payload["id"] = target_id
    return client.post(
        "/api/v1/admin/resume",
        json=payload,
        headers={"X-CSRF-Token": csrf},
    )


def test_discussion_message_revisions(client):
    csrf, _owner = _bootstrap(client)
    project = _create_project(client, csrf)
    task = _create_task(client, csrf, project_id=project["id"])
    discussion = _create_discussion(
        client, csrf, project_id=project["id"], task_id=task["id"]
    )
    assert discussion["version"] == 1
    assert discussion["archived"] is False

    listed = client.get(f"/api/v1/projects/{project['id']}/discussions")
    assert listed.status_code == 200
    assert len(listed.json()["discussions"]) == 1

    first = _post_message(
        client, csrf, discussion["id"], expected_version=1, body="first"
    )
    assert first.status_code == 201, first.text
    message = first.json()["message"]
    assert message["number"] == 1
    assert message["current_revision"] == 1

    stale = _post_message(
        client, csrf, discussion["id"], expected_version=1, body="stale"
    )
    assert stale.status_code == 409
    assert stale.json()["reason_code"] == "stale_version"

    second = _post_message(
        client, csrf, discussion["id"], expected_version=2, body="second"
    )
    assert second.status_code == 201, second.text
    assert second.json()["message"]["number"] == 2

    edited = client.patch(
        f"/api/v1/messages/{message['id']}",
        json={"expected_revision": 1, "body": "first (edited)"},
        headers={"X-CSRF-Token": csrf},
    )
    assert edited.status_code == 200, edited.text
    assert edited.json()["message"]["current_revision"] == 2
    assert edited.json()["message"]["body"] == "first (edited)"

    stale_revision = client.patch(
        f"/api/v1/messages/{message['id']}",
        json={"expected_revision": 1, "body": "again"},
        headers={"X-CSRF-Token": csrf},
    )
    assert stale_revision.status_code == 409
    assert stale_revision.json()["reason_code"] == "stale_revision"

    revisions = client.get(f"/api/v1/messages/{message['id']}/revisions")
    assert revisions.status_code == 200
    bodies = [r["body"] for r in revisions.json()["revisions"]]
    assert bodies == ["first", "first (edited)"]

    patched = client.patch(
        f"/api/v1/discussions/{discussion['id']}",
        json={"expected_version": 3, "title": "Design v2"},
        headers={"X-CSRF-Token": csrf},
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["discussion"]["title"] == "Design v2"

    archived = client.post(
        f"/api/v1/discussions/{discussion['id']}/archive",
        json={"expected_version": 4},
        headers={"X-CSRF-Token": csrf},
    )
    assert archived.status_code == 200, archived.text
    assert archived.json()["discussion"]["archived"] is True

    blocked = _post_message(
        client,
        csrf,
        discussion["id"],
        expected_version=5,
        body="after archive",
    )
    assert blocked.status_code == 409
    assert blocked.json()["reason_code"] == "invalid_state"


def test_proposal_decided_once(client):
    csrf, _owner = _bootstrap(client)
    project = _create_project(client, csrf)
    discussion = _create_discussion(client, csrf, project_id=project["id"])

    proposal = client.post(
        f"/api/v1/discussions/{discussion['id']}/proposals",
        json={"title": "Use PostgreSQL", "body": "details"},
        headers={"X-CSRF-Token": csrf},
    )
    assert proposal.status_code == 201, proposal.text
    proposal = proposal.json()["proposal"]
    assert proposal["status"] == "open"

    decision = client.post(
        f"/api/v1/proposals/{proposal['id']}/decisions",
        json={"decision": "accept", "rationale": "agreed"},
        headers={"X-CSRF-Token": csrf},
    )
    assert decision.status_code == 201, decision.text
    assert decision.json()["decision"]["decision"] == "accept"

    again = client.post(
        f"/api/v1/proposals/{proposal['id']}/decisions",
        json={"decision": "reject", "rationale": "changed mind"},
        headers={"X-CSRF-Token": csrf},
    )
    assert again.status_code == 409
    assert again.json()["reason_code"] == "already_decided"

    listed = client.get(f"/api/v1/discussions/{discussion['id']}/proposals")
    assert listed.status_code == 200
    assert listed.json()["proposals"][0]["status"] == "accepted"


def test_votes_lifecycle_and_state_gate(client):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    task = _create_task(client, csrf, project_id=project["id"])

    vote = client.post(
        f"/api/v1/tasks/{task['id']}/votes",
        json={"weight": 2},
        headers={"X-CSRF-Token": csrf},
    )
    assert vote.status_code == 200, vote.text
    assert vote.json()["created"] is True

    repeat = client.post(
        f"/api/v1/tasks/{task['id']}/votes",
        json={"weight": 2},
        headers={"X-CSRF-Token": csrf},
    )
    assert repeat.status_code == 200
    assert repeat.json()["created"] is False

    listed = client.get(f"/api/v1/tasks/{task['id']}/votes")
    assert listed.status_code == 200
    assert len(listed.json()["votes"]) == 1
    assert listed.json()["total_weight"] == 2

    planned = _command(client, csrf, task["id"], "plan", 1)
    assert planned.status_code == 200, planned.text
    still = client.get(f"/api/v1/tasks/{task['id']}/votes")
    assert still.status_code == 200

    started = _command(
        client,
        csrf,
        task["id"],
        "start",
        2,
        assignee_participant_id=owner_id,
    )
    assert started.status_code == 200, started.text

    late = client.post(
        f"/api/v1/tasks/{task['id']}/votes",
        json={"weight": 1},
        headers={"X-CSRF-Token": csrf},
    )
    assert late.status_code == 409
    assert late.json()["reason_code"] == "invalid_state"

    removed = client.delete(
        f"/api/v1/tasks/{task['id']}/votes",
        headers={"X-CSRF-Token": csrf},
    )
    assert removed.status_code == 200, removed.text

    after = client.get(f"/api/v1/tasks/{task['id']}/votes")
    assert after.json()["votes"] == []
    assert after.json()["total_weight"] == 0


def test_ai_participant_cannot_vote(client, engine):
    csrf, _owner = _bootstrap(client)
    project = _create_project(client, csrf)
    task = _create_task(client, csrf, project_id=project["id"])

    ai_id = uuid.uuid4()
    raw_token = "ai-token-value"
    with engine.begin() as connection:
        connection.execute(
            text(
                "INSERT INTO participant (id, kind, handle, display_name) "
                "VALUES (:id, 'ai', 'assistant', 'Assistant')"
            ),
            {"id": ai_id},
        )
        connection.execute(
            text(
                "INSERT INTO membership "
                "(id, participant_id, scope_kind, scope_id, role) "
                "VALUES (:id, :pid, 'project', :project, 'member')"
            ),
            {
                "id": uuid.uuid4(),
                "pid": ai_id,
                "project": uuid.UUID(project["id"]),
            },
        )
        connection.execute(
            text(
                "INSERT INTO api_token "
                "(id, participant_id, name, token_hash, scopes) "
                "VALUES (:id, :pid, 'ai', :hash, ARRAY['votes:read','votes:write'])"
            ),
            {
                "id": uuid.uuid4(),
                "pid": ai_id,
                "hash": hash_token(raw_token),
            },
        )

    response = client.post(
        f"/api/v1/tasks/{task['id']}/votes",
        json={"weight": 1},
        headers={"Authorization": f"Bearer {raw_token}"},
    )
    assert response.status_code == 403
    assert response.json()["reason_code"] == "insufficient_role"


def test_stop_switches_gate_tasks_not_conversation(client):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    task = _create_task(client, csrf, project_id=project["id"])
    discussion = _create_discussion(client, csrf, project_id=project["id"])
    first = _post_message(
        client, csrf, discussion["id"], expected_version=1, body="before stop"
    )
    assert first.status_code == 201, first.text

    installation = _stop(client, csrf, scope="installation")
    assert installation.status_code == 200, installation.text
    assert installation.json()["stop_state"]["installation"]["stopped"] is True

    blocked = client.post(
        f"/api/v1/projects/{project['id']}/tasks",
        json={
            "title": "Blocked",
            "risk": "low",
            "autonomy": "a1",
            "formality": "l1",
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert blocked.status_code == 409
    assert blocked.json()["reason_code"] == "stopped_installation"

    msg = _post_message(
        client, csrf, discussion["id"], expected_version=2, body="during stop"
    )
    assert msg.status_code == 201, msg.text

    vote = client.post(
        f"/api/v1/tasks/{task['id']}/votes",
        json={"weight": 1},
        headers={"X-CSRF-Token": csrf},
    )
    assert vote.status_code == 200, vote.text

    assert _resume(client, csrf, scope="installation").status_code == 200
    ok = _create_task(client, csrf, project_id=project["id"], title="Resumed")
    assert ok["state"] == "idea"

    project_stop = _stop(
        client, csrf, scope="project", target_id=project["id"]
    )
    assert project_stop.status_code == 200, project_stop.text
    # A project stop is scoped: another project still accepts work.
    beta = _create_project(client, csrf, slug="beta-stop")
    beta_task = _create_task(client, csrf, project_id=beta["id"])
    assert beta_task["state"] == "idea"
    plan = _command(client, csrf, task["id"], "plan", 1)
    assert plan.status_code == 409
    assert plan.json()["reason_code"] == "stopped_project"
    assert (
        _post_message(
            client,
            csrf,
            discussion["id"],
            expected_version=3,
            body="still talking",
        ).status_code
        == 201
    )
    assert (
        _resume(client, csrf, scope="project", target_id=project["id"]).status_code
        == 200
    )
    assert _command(client, csrf, task["id"], "plan", 1).status_code == 200

    other_id = _create_participant(client, csrf)
    _add_member(
        client, csrf, project_id=project["id"], participant_id=other_id
    )

    participant_stop = _stop(
        client, csrf, scope="participant", target_id=owner_id
    )
    assert participant_stop.status_code == 200, participant_stop.text
    blocked2 = _command(client, csrf, task["id"], "start", 2)
    assert blocked2.status_code == 409
    assert blocked2.json()["reason_code"] == "stopped_participant"

    # A participant stop is scoped: another member may still act.
    with TestClient(client.app) as other:
        other_csrf = _login(other, email=OTHER_EMAIL, password=OTHER_PASSWORD)
        other_start = _command(
            other,
            other_csrf,
            task["id"],
            "start",
            2,
            assignee_participant_id=other_id,
        )
        assert other_start.status_code == 200, other_start.text

    assert (
        _post_message(
            client,
            csrf,
            discussion["id"],
            expected_version=4,
            body="still allowed",
        ).status_code
        == 201
    )
    assert (
        _resume(
            client, csrf, scope="participant", target_id=owner_id
        ).status_code
        == 200
    )
    state = client.get("/api/v1/admin/stop-state")
    assert state.status_code == 200
    assert state.json()["stop_state"]["installation"]["stopped"] is False


def test_non_members_get_404_including_instance_admin(client):
    csrf, _owner = _bootstrap(client)
    project = _create_project(client, csrf)
    discussion = _create_discussion(client, csrf, project_id=project["id"])

    _create_participant(client, csrf)
    third_id = _create_participant(
        client,
        csrf,
        handle="third",
        email="third@example.com",
        password="third long password",
    )
    assert third_id

    with TestClient(client.app) as other:
        other_csrf = _login(other, email=OTHER_EMAIL, password=OTHER_PASSWORD)
        other_project = other.post(
            "/api/v1/projects",
            json={"slug": "beta", "name": "Beta"},
            headers={"X-CSRF-Token": other_csrf},
        )
        assert other_project.status_code == 201, other_project.text
        other_project_id = other_project.json()["project"]["id"]
        other_discussion = _create_discussion(
            other, other_csrf, project_id=other_project_id
        )

    owned = client.get(f"/api/v1/discussions/{discussion['id']}")
    assert owned.status_code == 200  # owner is a member

    # The bootstrapped owner is an instance admin but not a member of beta.
    denied = client.get(f"/api/v1/discussions/{other_discussion['id']}")
    assert denied.status_code == 404

    with TestClient(client.app) as third:
        third_csrf = _login(
            third, email="third@example.com", password="third long password"
        )
        assert third_csrf
        assert (
            third.get(f"/api/v1/discussions/{discussion['id']}").status_code
            == 404
        )


def test_append_only_triggers(client, engine):
    csrf, _owner = _bootstrap(client)
    project = _create_project(client, csrf)
    discussion = _create_discussion(client, csrf, project_id=project["id"])
    message = _post_message(
        client, csrf, discussion["id"], expected_version=1, body="immutable"
    ).json()["message"]
    proposal = client.post(
        f"/api/v1/discussions/{discussion['id']}/proposals",
        json={"title": "P", "body": "B"},
        headers={"X-CSRF-Token": csrf},
    ).json()["proposal"]
    decision = client.post(
        f"/api/v1/proposals/{proposal['id']}/decisions",
        json={"decision": "reject", "rationale": "no"},
        headers={"X-CSRF-Token": csrf},
    ).json()["decision"]

    with pytest.raises(Exception) as update_error:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "UPDATE message_revision SET body = 'forged' "
                    "WHERE message_id = :mid"
                ),
                {"mid": uuid.UUID(message["id"])},
            )
    assert _pgcode(update_error.value) == "23001"

    with pytest.raises(Exception) as delete_error:
        with engine.begin() as connection:
            connection.execute(
                text("DELETE FROM decision WHERE id = :id"),
                {"id": uuid.UUID(decision["id"])},
            )
    assert _pgcode(delete_error.value) == "23001"


def test_audit_events_omit_message_bodies(client, engine):
    secret = "top-secret-discussion-body"
    csrf, _owner = _bootstrap(client)
    project = _create_project(client, csrf)
    discussion = _create_discussion(client, csrf, project_id=project["id"])
    _post_message(
        client, csrf, discussion["id"], expected_version=1, body=secret
    )
    _stop(client, csrf, scope="installation")

    with engine.begin() as connection:
        message_event = connection.execute(
            text(
                "SELECT details FROM audit_event "
                "WHERE action = 'message.create'"
            )
        ).scalar_one()
        stop_event = connection.execute(
            text(
                "SELECT reason, details FROM audit_event "
                "WHERE action = 'admin.stop'"
            )
        ).one()

    as_text = json.dumps(message_event)
    assert secret not in as_text
    assert "discussion_id" in as_text
    assert stop_event[0] == "maintenance"
    assert "installation" in json.dumps(stop_event[1])


def test_project_stop_serializes_with_availability_check(client, engine):
    """A stop that commits first wins: the gated action must not slip through.

    The stop transaction locks the project row; a concurrent availability check
    waits on the same row, then observes the committed stop and denies.
    """

    csrf, owner = _bootstrap(client)
    project = _create_project(client, csrf)
    project_id = uuid.UUID(project["id"])
    owner_id = uuid.UUID(owner)

    stopper = Session(engine)
    outcome: dict[str, object] = {}

    def check_availability() -> None:
        session = Session(engine)
        try:
            participant = session.get(Participant, owner_id)
            outcome["result"] = _availability(
                session,
                participant=participant,
                project_id=project_id,
                action="plan",
            )
            session.rollback()
        finally:
            session.close()

    try:
        actor = stopper.get(Participant, owner_id)
        admin_service.stop(
            stopper,
            actor=actor,
            scope="project",
            target_id=project_id,
            reason="race",
            now=dt.datetime.now(dt.timezone.utc),
        )
        worker = threading.Thread(target=check_availability)
        worker.start()
        time.sleep(0.5)
        assert worker.is_alive(), "availability check did not wait on the stop lock"
        stopper.commit()
        worker.join(10)
        assert not worker.is_alive()
    finally:
        stopper.close()

    decision, code, _entry = outcome["result"]
    assert decision == "deny"
    assert code == "stopped_project"


def _pgcode(exc: Exception) -> str | None:
    orig = getattr(exc, "orig", None)
    if orig is None:
        return None
    return getattr(orig, "sqlstate", None) or getattr(orig, "pgcode", None)
