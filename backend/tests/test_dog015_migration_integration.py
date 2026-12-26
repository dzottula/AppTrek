"""DOG-01.5 Block B regressions: migration 0035 (H3), repair-vs-link race
(R1) and claim-lease clearing after archive (R3).

Requires a real PostgreSQL (``APPTREK_IT=1``).
"""

import pathlib
import threading
import time
import uuid

import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select, text
from sqlalchemy.orm import sessionmaker

from app.config import Settings
from app.main import create_app
from app.models.gateway import Colleague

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
        app_secret_key="unit-test-secret-key-for-dog015-migration",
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
def session_factory(engine):
    return sessionmaker(bind=engine, expire_on_commit=False)


@pytest.fixture
def client(app):
    with TestClient(app) as test_client:
        yield test_client


# ------------------------------------------------------------------ helpers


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


def _create_colleague(client: TestClient, csrf: str, handle: str = "worker") -> dict:
    response = client.post(
        "/api/v1/colleagues",
        json={
            "name": handle.title(),
            "handle": handle,
            "role": "developer",
            "kind": "external",
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["colleague"]


def _create_project(client: TestClient, csrf: str, slug: str = "alpha") -> dict:
    response = client.post(
        "/api/v1/projects",
        json={"slug": slug, "name": slug.title()},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["project"]


def _add_member(client: TestClient, csrf: str, *, project_id: str, participant_id: str):
    response = client.post(
        f"/api/v1/projects/{project_id}/members",
        json={"participant_id": participant_id, "role": "member"},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text


def _create_task(client: TestClient, csrf: str, *, project_id: str, title: str = "Task") -> dict:
    response = client.post(
        f"/api/v1/projects/{project_id}/tasks",
        json={"title": title, "risk": "low", "autonomy": "a1", "formality": "l1"},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["task"]


def _command(client: TestClient, csrf: str, task_id: str, name: str, version: int, **extra):
    response = client.post(
        f"/api/v1/tasks/{task_id}/commands",
        json={"command": name, "expected_version": version, **extra},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 200, response.text
    return response


def _spec(client: TestClient, csrf: str, task_id: str, expected_version: int) -> dict:
    response = client.post(
        f"/api/v1/tasks/{task_id}/spec-revisions",
        json={"body": "spec", "expected_version": expected_version},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["spec_revision"]


def _issue_token(client: TestClient, csrf: str, *, project_id: str, assignment_id: str):
    response = client.post(
        f"/api/v1/projects/{project_id}/tokens",
        json={
            "name": "harness",
            "scopes": ["assignment:read", "assignment:claim", "submission:write"],
            "assignment_id": assignment_id,
            "expires_in_days": 7,
        },
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": uuid.uuid4().hex},
    )
    assert response.status_code == 201, response.text
    return response.json()


def _query(app, sql: str, params: dict | None = None):
    db_engine = create_engine(app.state.settings.database_url)
    try:
        with db_engine.begin() as connection:
            return [
                tuple(row) for row in connection.execute(text(sql), params or {}).all()
            ]
    finally:
        db_engine.dispose()


def _exec(db_engine, sql: str, params: dict | None = None) -> None:
    with db_engine.begin() as connection:
        connection.execute(text(sql), params or {})


def _archived_executor_chain(client: TestClient, csrf: str, handle: str, engine):
    """Colleague + project + started task with an active assignment, claim
    lease, bound token and spec — the state 0035 must fully reconcile."""

    colleague = _create_colleague(client, csrf, handle=handle)
    project = _create_project(client, csrf, slug=f"{handle.replace('_', '')}p")
    _add_member(
        client, csrf, project_id=project["id"], participant_id=colleague["participant_id"]
    )
    task = _create_task(client, csrf, project_id=project["id"])
    _command(client, csrf, task["id"], "plan", 1)
    _command(
        client, csrf, task["id"], "start", 2,
        assignee_participant_id=colleague["participant_id"],
    )
    spec = _spec(client, csrf, task["id"], 3)
    assignment_id = str(
        _query(
            client.app,
            "SELECT id FROM assignment WHERE task_id = :t AND released_at IS NULL",
            {"t": task["id"]},
        )[0][0]
    )
    issued = _issue_token(
        client, csrf, project_id=project["id"], assignment_id=assignment_id
    )
    token_id = issued["token"]["id"]
    # A live-looking claim lease on the active assignment.
    _exec(
        engine,
        "UPDATE assignment SET claimed_at = now(), "
        "lease_expires_at = now() + interval '1 hour', "
        "claim_token_id = :tok, claim_spec_revision_id = :spec WHERE id = :a",
        {"tok": token_id, "spec": spec["id"], "a": assignment_id},
    )
    return colleague, project, task, spec, assignment_id, token_id


# --------------------------------------------------------- H3 migration 0035


def test_migration_0035_releases_archived_executor_from_0033(
    app, client, postgres_url, engine
):
    """Non-empty 0033 database: archived participant with an active
    colleague, active assignment, claim lease, unrevoked token and an
    unfinished task. The upgrade completes the reconciliation."""

    csrf, owner_id = _bootstrap(client)
    colleague, project, task, spec, assignment_id, token_id = _archived_executor_chain(
        client, csrf, handle="m35a", engine=engine
    )
    participant_id = colleague["participant_id"]

    # A finished task of the same executor must stay untouched.
    done_task = _create_task(client, csrf, project_id=project["id"], title="Done")
    _command(client, csrf, done_task["id"], "plan", 1)
    _exec(
        engine,
        "UPDATE task SET state = 'done', done_at = now(), version = 7, "
        "assignee_participant_id = :p WHERE id = :t",
        {"p": participant_id, "t": done_task["id"]},
    )
    revisions_before = _query(
        app, "SELECT id, revision_number FROM colleague_revision ORDER BY id"
    )
    uuids_before = _query(
        app, "SELECT id FROM assignment WHERE id = :a", {"a": assignment_id}
    )

    alembic_config = Config(str(BACKEND_DIR / "alembic.ini"))
    command.downgrade(alembic_config, "0033_document_proposals")

    # Legacy 0033 state: archived executor paired with an active colleague,
    # active assignment with a live lease and an unrevoked bound token.
    _exec(engine, "UPDATE participant SET archived_at = now() WHERE id = :p", {"p": participant_id})
    _exec(engine, "UPDATE colleague SET status = 'active' WHERE id = :c", {"c": colleague["id"]})
    assert _query(
        app, "SELECT released_at FROM assignment WHERE id = :a", {"a": assignment_id}
    )[0][0] is None

    command.upgrade(alembic_config, "head")

    # Statuses are reconciled (archive wins).
    assert _query(
        app, "SELECT status FROM colleague WHERE id = :c", {"c": colleague["id"]}
    )[0][0] == "archived"
    # The bound token is revoked.
    assert _query(
        app, "SELECT revoked_at FROM api_token WHERE id = :t", {"t": token_id}
    )[0][0] is not None
    # The assignment is released, its lease is gone and the row (UUID) is kept.
    released = _query(
        app,
        "SELECT released_at, claimed_at, lease_expires_at, claim_token_id, "
        "claim_spec_revision_id FROM assignment WHERE id = :a",
        {"a": assignment_id},
    )[0]
    assert released[0] is not None
    assert released[1] is None and released[2] is None
    assert released[3] is None and released[4] is None
    assert _query(app, "SELECT id FROM assignment WHERE id = :a", {"a": assignment_id}) == uuids_before
    # The unfinished task is planned again under the lifecycle contract.
    task_row = _query(
        app,
        "SELECT state, assignee_participant_id, done_at, version FROM task WHERE id = :t",
        {"t": task["id"]},
    )[0]
    assert task_row[0] == "planned"
    assert task_row[1] is None
    assert task_row[2] is None
    assert int(task_row[3]) == 5  # start+spec bumps; migration unassign: 4 -> 5
    # The lifecycle audit trail exists.
    event = _query(
        app,
        "SELECT from_state, to_state, command, version_before, version_after, reason "
        "FROM task_event WHERE task_id = :t AND command = 'unassign' "
        "ORDER BY at DESC LIMIT 1",
        {"t": task["id"]},
    )[0]
    assert event[0] == "in_progress" and event[1] == "planned"
    assert int(event[3]) == 4 and int(event[4]) == 5
    assert "archived" in event[5]
    assert (
        _query(
            app,
            "SELECT count(*) FROM audit_event WHERE action = 'task.unassign' "
            "AND target_id = :t",
            {"t": task["id"]},
        )[0][0]
        >= 1
    )
    # The done task and its attribution are untouched.
    done_row = _query(
        app,
        "SELECT state, assignee_participant_id, done_at, version FROM task WHERE id = :t",
        {"t": done_task["id"]},
    )[0]
    assert done_row[0] == "done"
    assert done_row[1] == uuid.UUID(participant_id)
    assert done_row[2] is not None
    assert int(done_row[3]) == 7
    assert (
        _query(
            app,
            "SELECT count(*) FROM task_event WHERE task_id = :t AND command = 'unassign'",
            {"t": done_task["id"]},
        )[0][0]
        == 0
    )
    # Revisions, sessions and history preserved.
    assert _query(
        app, "SELECT id, revision_number FROM colleague_revision ORDER BY id"
    ) == revisions_before
    # Re-running the migration on the reconciled database changes nothing.
    command.upgrade(alembic_config, "head")
    assert _query(
        app,
        "SELECT released_at FROM assignment WHERE id = :a",
        {"a": assignment_id},
    )[0][0] == released[0]


def test_migration_0035_fixes_database_already_on_0034(
    app, client, postgres_url, engine
):
    """A database that already ran the old 0034 still gets the missing
    reconciliation: 0035 runs on top of it and releases the assignment."""

    csrf, owner_id = _bootstrap(client)
    colleague, project, task, spec, assignment_id, token_id = _archived_executor_chain(
        client, csrf, handle="m35b", engine=engine
    )
    participant_id = colleague["participant_id"]

    alembic_config = Config(str(BACKEND_DIR / "alembic.ini"))
    # Step back to the 0034 revision (0035 body has not run on this state).
    command.downgrade(alembic_config, "0034_colleague_lifecycle")

    # Simulate the state the old 0034 left behind: statuses/tokens already
    # reconciled for the colleague side, but the assignment, lease and task
    # of the archived executor are untouched.
    _exec(engine, "UPDATE participant SET archived_at = now() WHERE id = :p", {"p": participant_id})
    _exec(engine, "UPDATE colleague SET status = 'archived' WHERE id = :c", {"c": colleague["id"]})
    _exec(engine, "UPDATE api_token SET revoked_at = now() WHERE id = :t", {"t": token_id})
    assert _query(
        app, "SELECT released_at FROM assignment WHERE id = :a", {"a": assignment_id}
    )[0][0] is None
    assert _query(
        app, "SELECT state, assignee_participant_id FROM task WHERE id = :t",
        {"t": task["id"]},
    )[0] == ("in_progress", uuid.UUID(participant_id))

    command.upgrade(alembic_config, "head")

    released = _query(
        app,
        "SELECT released_at, claimed_at, lease_expires_at FROM assignment WHERE id = :a",
        {"a": assignment_id},
    )[0]
    assert released[0] is not None
    assert released[1] is None and released[2] is None
    task_row = _query(
        app,
        "SELECT state, assignee_participant_id, version FROM task WHERE id = :t",
        {"t": task["id"]},
    )[0]
    assert task_row[0] == "planned"
    assert task_row[1] is None
    assert int(task_row[2]) == 5
    assert (
        _query(
            app,
            "SELECT count(*) FROM audit_event WHERE action = 'task.unassign' "
            "AND target_id = :t",
            {"t": task["id"]},
        )[0][0]
        >= 1
    )
    # After the reconciliation a restore does not revive the old assignment:
    # even a fresh token on the old assignment is refused.
    restored = client.post(
        f"/api/v1/colleagues/{colleague['id']}/restore", headers={"X-CSRF-Token": csrf}
    )
    assert restored.status_code == 200
    assert restored.json()["colleague"]["status"] == "active"
    assert _query(app, "SELECT archived_at FROM participant WHERE id=:p", {"p": participant_id})[0][0] is None
    response = client.post(
        f"/api/v1/projects/{project['id']}/tokens",
        json={
            "name": "harness",
            "scopes": ["assignment:read"],
            "assignment_id": assignment_id,
            "expires_in_days": 7,
        },
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": uuid.uuid4().hex},
    )
    assert response.status_code == 422, response.text
    assert response.json()["reason_code"] == "invalid_assignment"


# ------------------------------------------------------- R1 repair vs link


def _unlink_participant(engine, colleague: dict):
    _exec(
        engine,
        "UPDATE colleague SET participant_id = NULL WHERE id = :c",
        {"c": colleague["id"]},
    )
    _exec(
        engine,
        "DELETE FROM participant WHERE id = :p",
        {"p": colleague["participant_id"]},
    )


def test_repair_and_link_identity_same_card_concurrently(client, session_factory, engine):
    """R1: concurrent repair and normal linking (PUT identity) of the same
    card produce exactly one explicit link to one stable participant UUID;
    repair stays idempotent. Includes the technical-handle conflict case."""

    csrf, owner_id = _bootstrap(client)

    for attempt, handle in enumerate(("racecard", "conflictcard")):
        if attempt == 1:
            # Technical-handle conflict: a human already owns ai_conflictcard.
            human = client.post(
                "/api/v1/participants",
                json={
                    "handle": "ai_conflictcard",
                    "display_name": "Taker",
                    "email": "taker@example.com",
                    "password": "a long test password",
                },
                headers={"X-CSRF-Token": csrf},
            )
            assert human.status_code == 201, human.text
        colleague = _create_colleague(client, csrf, handle=handle)
        original_uuid = colleague["participant_id"]
        _unlink_participant(engine, colleague)

        barrier = threading.Barrier(2)
        results: dict = {}

        def do_repair():
            try:
                barrier.wait(timeout=10)
                results["repair"] = client.post(
                    "/api/v1/colleagues/participants/repair",
                    headers={"X-CSRF-Token": csrf},
                )
            except BaseException as exc:  # noqa: BLE001
                results["repair_error"] = exc

        def do_link():
            try:
                barrier.wait(timeout=10)
                results["link"] = client.post(
                    f"/api/v1/colleagues/{colleague['id']}/participant",
                    headers={"X-CSRF-Token": csrf},
                )
            except BaseException as exc:  # noqa: BLE001
                results["link_error"] = exc

        one = threading.Thread(target=do_repair, daemon=True)
        two = threading.Thread(target=do_link, daemon=True)
        one.start()
        two.start()
        one.join(timeout=30)
        two.join(timeout=30)
        assert not one.is_alive() and not two.is_alive(), "repair vs link deadlock"
        assert "repair_error" not in results, results.get("repair_error")
        assert "link_error" not in results, results.get("link_error")
        assert results["repair"].status_code == 200, results["repair"].text
        assert results["link"].status_code == 200, results["link"].text

        linked = _query(
            client.app,
            "SELECT participant_id FROM colleague WHERE id = :c",
            {"c": colleague["id"]},
        )[0][0]
        assert linked is not None
        # Exactly one AI participant belongs to this card.
        count = _query(
            client.app,
            "SELECT count(*) FROM participant WHERE kind = 'ai' AND ("
            "id = :linked OR handle LIKE :prefix)",
            {"linked": str(linked), "prefix": f"ai_{handle}%"},
        )[0][0]
        assert int(count) == 1, "no extra participant may be created"
        # Repair is idempotent: a second call links nothing.
        second = client.post(
            "/api/v1/colleagues/participants/repair",
            headers={"X-CSRF-Token": csrf},
        )
        assert second.status_code == 200
        assert second.json()["linked"] == []
        after = _query(
            client.app,
            "SELECT participant_id FROM colleague WHERE id = :c",
            {"c": colleague["id"]},
        )[0][0]
        assert after == linked


# ------------------------------------------------------------- R3 claim fields


def test_archive_clears_claim_lease_of_released_assignment(client, engine):
    """R3: after archiving an executor with a live claim lease the released
    assignment keeps no lease fields, so saved claim data cannot be read as
    a valid lease; renew/submit on the released assignment are refused."""

    csrf, owner_id = _bootstrap(client)
    colleague, project, task, spec, assignment_id, token_id = _archived_executor_chain(
        client, csrf, handle="claimr3", engine=engine
    )

    # Before the archive the lease fields are set.
    before = _query(
        client.app,
        "SELECT claimed_at, lease_expires_at, claim_token_id FROM assignment WHERE id = :a",
        {"a": assignment_id},
    )[0]
    assert before[0] is not None and before[2] is not None

    response = client.post(
        f"/api/v1/participants/{colleague['participant_id']}/archive",
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 200, response.text

    released = _query(
        client.app,
        "SELECT released_at, claimed_at, lease_expires_at, claim_token_id, "
        "claim_spec_revision_id FROM assignment WHERE id = :a",
        {"a": assignment_id},
    )[0]
    assert released[0] is not None
    assert released[1] is None and released[2] is None
    assert released[3] is None and released[4] is None
    # History is kept: the task events of the start/unassign remain.
    assert (
        _query(
            client.app,
            "SELECT count(*) FROM task_event WHERE task_id = :t",
            {"t": task["id"]},
        )[0][0]
        >= 2
    )
    # The task is planned again; no new assignment appears.
    state = _query(
        client.app,
        "SELECT state, assignee_participant_id FROM task WHERE id = :t",
        {"t": task["id"]},
    )[0]
    assert state == ("planned", None)


@pytest.mark.parametrize("scenario", ["reverse", "released", "normal", "already_0035"])
def test_reconcile_archive_in_both_directions(app, client, postgres_url, engine, scenario):
    csrf, _ = _bootstrap(client)
    card, _, task, _, aid, _ = _archived_executor_chain(client, csrf, handle="archive", engine=engine)
    source = "0035_archive_pair_assignments" if scenario == "already_0035" else "0034_colleague_lifecycle"
    cfg = Config(str(BACKEND_DIR / "alembic.ini"))
    command.downgrade(cfg, source)
    _exec(engine, "UPDATE colleague SET status='archived' WHERE id=:c", {"c": card["id"]})
    if scenario not in ("reverse", "already_0035"):
        _exec(engine, "UPDATE participant SET archived_at=now() WHERE id=:p", {"p": card["participant_id"]})
    if scenario == "released":
        _exec(engine, "UPDATE assignment SET released_at=now() WHERE id=:a", {"a": aid})
    _exec(engine, "UPDATE task SET state='in_review' WHERE id=:t", {"t": task["id"]})

    def snapshot():
        return tuple(_query(app, """
            SELECT p.archived_at IS NOT NULL, a.released_at IS NOT NULL,
                   a.claimed_at IS NULL AND a.lease_expires_at IS NULL
                     AND a.claim_token_id IS NULL AND a.claim_spec_revision_id IS NULL,
                   k.revoked_at IS NOT NULL, t.state, t.version,
                   (SELECT count(*) FROM task_event WHERE task_id=t.id AND command='unassign'),
                   (SELECT count(*) FROM audit_event WHERE target_id=CAST(t.id AS text)
                    AND action='task.unassign' AND actor_participant_id IS NULL)
            FROM assignment a JOIN participant p ON p.id=a.participant_id
            JOIN task t ON t.id=a.task_id JOIN api_token k ON k.assignment_id=a.id
            WHERE a.id=:a
        """, {"a": aid})[0])

    command.upgrade(cfg, "head")
    before = snapshot()
    # Data downgrade is intentionally a no-op. Execute the reconciliation again.
    command.downgrade(cfg, source)
    command.upgrade(cfg, "head")
    assert snapshot() == before
    assert before == (True, True, True, True, "planned", 5, 1, 1)
