"""Integration tests for ТЗ-03 completion, package A (A1-A5).

Covers manual claims, publication provenance, immutable binding snapshots,
bounded waiting and the acceptance gate. Runs against a real PostgreSQL
(``APPTREK_IT=1``); GitHub is a local ``httpx.MockTransport``.
"""

import pathlib
import uuid
from types import SimpleNamespace

import httpx
import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select, text
from sqlalchemy.orm import sessionmaker

from app import worker
from app.config import Settings
from app.main import create_app
from app.models.project_policy import ProjectPolicy
from app.models.repository import Publication
from app.models.work import Evidence
from app.services import github, publications

BACKEND_DIR = pathlib.Path(__file__).resolve().parents[1]

pytestmark = pytest.mark.integration

OWNER_EMAIL = "owner@example.com"
OWNER_PASSWORD = "correct horse battery staple"
OWNER_HANDLE = "owner"
MEMBER_EMAIL = "reviewer@example.com"
MEMBER_PASSWORD = "another long password"
MEMBER_HANDLE = "reviewer"

FAKE_BASE_URL = "http://127.0.0.1:9999"
TOKEN = "ghp_super-secret-token-abcd"

BASE_OLD = "b" * 40
BASE_NEW = "c" * 40
HEAD_1 = "1" * 40
HEAD_2 = "2" * 40
HEAD_3 = "3" * 40
HEAD_4 = "4" * 40
MERGE_1 = "a1" * 20
MERGE_2 = "a2" * 20
MERGE_3 = "a3" * 20
FABRICATED = "f" * 40
TREE_1 = "d1" * 20
TREE_2 = "d2" * 20
TREE_3 = "d3" * 20
TREE_4 = "d4" * 20
TREE_5 = "d5" * 20

CRITERIA = [
    {
        "key": "unit-tests",
        "title": "Unit tests pass",
        "required": True,
        "evidence_kind": "manual",
    }
]

TRUNCATE_TABLES = (
    "job, outbox_event, idempotency_key, instance_settings, "
    "publication, git_fact, repository_binding, repository_metadata, "
    "audit_event, login_attempt, login_challenge, totp_backup_code, "
    "api_token, session, invitation, membership, human_account, ai_profile, "
    "task_event, review_resolution, evidence, approval, review, submission, "
    "run, assignment, spec_revision, task, project_policy, model_budget, "
    "model_run, colleague_revision, colleague, model_config, model_provider, "
    "participant, project"
)


class FakeGitHub:
    """Deterministic GitHub with explicit per-pair compare results."""

    def __init__(self) -> None:
        self.commits: dict[str, dict] = {}
        self.branches: dict[str, str] = {}
        self.compares: dict[tuple[str, str], dict] = {}
        self.check_runs: list[dict] = []
        self.total_count = 0
        self.protection: dict | None = None
        self.pulls: dict[int, dict] = {}
        self.calls: list[str] = []

    def add_commit(
        self,
        sha: str,
        *,
        tree: str | None = None,
        parents: list[str] | None = None,
    ) -> None:
        self.commits[sha] = {
            "sha": sha,
            "commit": {
                "message": "test commit",
                "author": {"date": "2026-12-13T00:00:00Z"},
                "tree": {"sha": tree or sha},
            },
            "parents": [{"sha": parent} for parent in (parents or [])],
        }

    def set_compare(
        self,
        base: str,
        head: str,
        *,
        status: str,
        ahead_by: int = 0,
        behind_by: int = 0,
        merge_base: str | None = None,
        files: list[str] | None = None,
    ) -> None:
        self.compares[(base, head)] = {
            "status": status,
            "ahead_by": ahead_by,
            "behind_by": behind_by,
            "merge_base_commit": (
                {"sha": merge_base} if merge_base is not None else None
            ),
            "files": [{"filename": name} for name in (files or [])],
        }

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.calls.append(str(request.url))
        path = request.url.path
        if path.endswith("/check-runs"):
            return httpx.Response(
                200,
                json={
                    "total_count": self.total_count,
                    "check_runs": self.check_runs,
                },
            )
        if path.endswith("/protection"):
            if self.protection is None:
                return httpx.Response(404, json={"message": "Not Found"})
            return httpx.Response(200, json=self.protection)
        if "/pulls/" in path:
            number = int(path.rsplit("/", 1)[-1])
            body = self.pulls.get(number)
            if body is None:
                return httpx.Response(404, json={"message": "Not Found"})
            return httpx.Response(200, json=body)
        if "/compare/" in path:
            pair = path.split("/compare/", 1)[1]
            base, head = pair.split("...", 1)
            body = self.compares.get((base, head))
            if body is None:
                return httpx.Response(
                    200,
                    json={
                        "status": "behind",
                        "ahead_by": 0,
                        "behind_by": 1,
                        "files": [],
                    },
                )
            return httpx.Response(
                200,
                json={
                    **body,
                    "additions": 3,
                    "deletions": 1,
                },
            )
        if "/commits/" in path:
            sha = path.rsplit("/", 1)[-1]
            sha = self.branches.get(sha, sha)
            if sha in self.commits:
                return httpx.Response(200, json=self.commits[sha])
            return httpx.Response(404, json={"message": "Not Found"})
        return httpx.Response(404, json={"message": "Not Found"})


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
    publications.set_transport_override(None)


@pytest.fixture
def fake() -> FakeGitHub:
    return FakeGitHub()


@pytest.fixture
def engine(postgres_url: str):
    db_engine = create_engine(postgres_url)
    yield db_engine
    db_engine.dispose()


@pytest.fixture
def session_factory(engine):
    return sessionmaker(bind=engine, expire_on_commit=False)


@pytest.fixture
def settings(postgres_url: str) -> Settings:
    return Settings(
        database_url=postgres_url,
        app_secret_key="unit-test-secret-key-for-tz03-a",
        session_cookie_secure=False,
        trust_forwarded_for=True,
        argon2_time_cost=2,
        argon2_memory_cost=16384,
        argon2_parallelism=2,
        gateway_egress_allowlist="127.0.0.1:9999",
    )


@pytest.fixture
def app(settings: Settings, fake: FakeGitHub):
    application = create_app(settings)
    transport = httpx.MockTransport(fake.handler)
    application.state.github_transport = transport
    publications.set_transport_override(transport)
    return application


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


def _create_project(client: TestClient, csrf: str, slug: str = "alpha") -> dict:
    response = client.post(
        "/api/v1/projects",
        json={"slug": slug, "name": slug.title()},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["project"]


def _bind(
    client: TestClient,
    csrf: str,
    project_id: str,
    *,
    name: str = "widgets",
    base_branch: str = "main",
    token: str | None = TOKEN,
    replace_token: bool = False,
    enabled: bool = True,
) -> None:
    response = client.put(
        f"/api/v1/projects/{project_id}/repository",
        json={
            "owner": "acme",
            "name": name,
            "base_branch": base_branch,
            "token": token,
            "replace_token": replace_token,
            "api_base_url": FAKE_BASE_URL,
            "is_enabled": enabled,
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 200, response.text


def _command(client, csrf, task_id, command, expected_version, **extra):
    return client.post(
        f"/api/v1/tasks/{task_id}/commands",
        json={"command": command, "expected_version": expected_version, **extra},
        headers={"X-CSRF-Token": csrf},
    )


def _setup(
    client: TestClient,
    fake: FakeGitHub,
    *,
    head_sha: str = HEAD_1,
    bind: bool = True,
    review: bool = True,
) -> SimpleNamespace:
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    if bind:
        _bind(client, csrf, project["id"])
    task = client.post(
        f"/api/v1/projects/{project['id']}/tasks",
        json={"title": "Task", "risk": "low", "autonomy": "a1", "formality": "l1"},
        headers={"X-CSRF-Token": csrf},
    ).json()["task"]
    task_id = task["id"]
    assert _command(client, csrf, task_id, "plan", 1).status_code == 200
    assert (
        _command(
            client, csrf, task_id, "start", 2, assignee_participant_id=owner_id
        ).status_code
        == 200
    )
    spec = client.post(
        f"/api/v1/tasks/{task_id}/spec-revisions",
        json={
            "body": "spec body",
            "expected_version": 3,
            "criteria": CRITERIA,
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert spec.status_code == 201, spec.text
    submission = client.post(
        f"/api/v1/tasks/{task_id}/submissions",
        json={
            "summary": "implemented",
            "payload": {"files": ["app.py"], "head_sha": head_sha},
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert submission.status_code == 201, submission.text
    submission_id = submission.json()["submission"]["id"]
    assert (
        client.post(
            f"/api/v1/tasks/{task_id}/evidence",
            json={
                "kind": "test",
                "uri_or_text": "pytest: passed",
                "submission_id": submission_id,
                "criterion": "unit-tests",
                "status": "passed",
            },
            headers={"X-CSRF-Token": csrf},
        ).status_code
        == 201
    )
    assert _command(client, csrf, task_id, "submit_review", 4).status_code == 200
    reviewer_id = client.post(
        "/api/v1/participants",
        json={
            "handle": MEMBER_HANDLE,
            "display_name": "Reviewer",
            "email": MEMBER_EMAIL,
            "password": MEMBER_PASSWORD,
        },
        headers={"X-CSRF-Token": csrf},
    ).json()["participant"]["id"]
    assert (
        client.post(
            f"/api/v1/projects/{project['id']}/members",
            json={"participant_id": reviewer_id, "role": "member"},
            headers={"X-CSRF-Token": csrf},
        ).status_code
        == 201
    )
    if review:
        _review(client.app, task_id, submission_id)
    return SimpleNamespace(
        csrf=csrf,
        owner_id=owner_id,
        reviewer_id=reviewer_id,
        project_id=project["id"],
        task_id=task_id,
        submission_id=submission_id,
    )


def _review(app, task_id: str, submission_id: str) -> None:
    with TestClient(app) as reviewer:
        csrf = _login(reviewer, email=MEMBER_EMAIL, password=MEMBER_PASSWORD)
        response = reviewer.post(
            f"/api/v1/tasks/{task_id}/reviews",
            json={"submission_id": submission_id, "verdict": "approve"},
            headers={"X-CSRF-Token": csrf},
        )
        assert response.status_code == 201, response.text


def _set_compare_merge(fake: FakeGitHub, *, head: str, merged: str) -> None:
    fake.branches["main"] = merged
    fake.set_compare(merged, "main", status="ahead", ahead_by=1)


def _confirm(client, csrf, task_id, merged_sha=MERGE_1, **extra):
    return client.post(
        f"/api/v1/tasks/{task_id}/publication",
        json={"merged_sha": merged_sha, **extra},
        headers={"X-CSRF-Token": csrf},
    )


def _approve(client, csrf, task_id, version=5):
    return _command(client, csrf, task_id, "approve", version)


def _stored(session_factory, task_id: str) -> Publication:
    with session_factory() as db:
        return db.execute(
            Publication.__table__.select().where(
                Publication.__table__.c.task_id == task_id
            )
        ).mappings().one()


def _publication_count(session_factory, task_id: str) -> int:
    with session_factory() as db:
        return db.execute(
            text("SELECT count(*) FROM publication WHERE task_id = :tid"),
            {"tid": task_id},
        ).scalar_one()


def _backdate(session_factory, task_id: str, interval: str = "10 minutes") -> None:
    with session_factory() as db:
        db.execute(
            text(
                "UPDATE publication SET last_reconcile_at = "
                f"now() - interval '{interval}' WHERE task_id = :tid"
            ),
            {"tid": task_id},
        )
        db.commit()


def _expire_deadline(session_factory, task_id: str) -> None:
    with session_factory() as db:
        db.execute(
            text(
                "UPDATE publication SET deadline_at = "
                "now() - interval '1 minute' WHERE task_id = :tid"
            ),
            {"tid": task_id},
        )
        db.commit()


def _set_state(session_factory, task_id: str, state: str) -> None:
    with session_factory() as db:
        db.execute(
            text("UPDATE publication SET state = :state WHERE task_id = :tid"),
            {"state": state, "tid": task_id},
        )
        db.commit()


def _event_count(session_factory, event_type: str, task_id: str) -> int:
    with session_factory() as db:
        return db.execute(
            text(
                "SELECT count(*) FROM outbox_event "
                "WHERE event_type = :et AND payload->>'task_id' = :tid"
            ),
            {"et": event_type, "tid": task_id},
        ).scalar_one()


def _tick(session_factory, settings) -> dict[str, int]:
    return worker.run_once(
        session_factory, settings=settings, worker_id="w-tz03-a"
    )


def _expire_publication(session_factory, task_id: str) -> None:
    _expire_deadline(session_factory, task_id)


# --- A1: manual claim -------------------------------------------------------


def test_manual_claim_requires_a_reason(client: TestClient, fake: FakeGitHub):
    setup = _setup(client, fake)

    missing = _confirm(client, setup.csrf, setup.task_id, MERGE_1, manual=True)
    assert missing.status_code == 422, missing.text

    short = _confirm(
        client, setup.csrf, setup.task_id, MERGE_1, manual=True, reason="short"
    )
    assert short.status_code == 422, short.text
    assert _publication_count_from_client(client, setup.task_id) == 0


def test_manual_claim_is_claimed_and_does_not_release_gate(
    client: TestClient, fake: FakeGitHub, session_factory
):
    setup = _setup(client, fake)
    calls_before = len(fake.calls)

    response = _confirm(
        client,
        setup.csrf,
        setup.task_id,
        MERGE_1,
        manual=True,
        reason="merged by hand in the protected branch",
    )
    assert response.status_code == 201, response.text
    body = response.json()
    publication = body["publication"]
    assert publication["state"] == "claimed"
    assert publication["method"] == "manual_claim"
    assert publication["confirmed_at"] is None
    assert body["reason_code"] == "publication_unverified"
    assert len(fake.calls) == calls_before

    blocked = _approve(client, setup.csrf, setup.task_id)
    assert blocked.status_code == 409, blocked.text
    assert blocked.json()["reason_code"] == "publication_required"

    fetched = client.get(f"/api/v1/tasks/{setup.task_id}/publication")
    assert fetched.status_code == 200
    assert fetched.json()["publication"]["state"] == "claimed"


def test_claimed_publication_is_confirmed_by_the_poller(
    client: TestClient,
    fake: FakeGitHub,
    session_factory,
    settings: Settings,
):
    setup = _setup(client, fake, head_sha=MERGE_1)
    fake.add_commit(MERGE_1, tree=TREE_1)
    fake.add_commit(BASE_NEW, tree=TREE_2)
    fake.branches["main"] = MERGE_1
    fake.set_compare(MERGE_1, "main", status="behind")

    claim = _confirm(
        client,
        setup.csrf,
        setup.task_id,
        MERGE_1,
        manual=True,
        reason="merged by hand in the protected branch",
    )
    assert claim.status_code == 201, claim.text
    assert claim.json()["publication"]["state"] == "claimed"

    fake.set_compare(MERGE_1, "main", status="ahead")
    _backdate(session_factory, setup.task_id)
    _tick(session_factory, settings)

    stored = _stored(session_factory, setup.task_id)
    assert stored["state"] == "confirmed"
    assert stored["method"] == "github_confirmed"


def _publication_count_from_client(client: TestClient, task_id: str) -> int:
    fetched = client.get(f"/api/v1/tasks/{task_id}/publication")
    assert fetched.status_code == 200
    return 0 if fetched.json()["publication"] is None else 1


# --- A2: provenance ---------------------------------------------------------


def test_merge_commit_provenance_is_recorded(
    client: TestClient, fake: FakeGitHub, session_factory
):
    setup = _setup(client, fake, head_sha=HEAD_1)
    fake.add_commit(HEAD_1, tree=TREE_1)
    fake.add_commit(MERGE_1, tree=TREE_2, parents=[HEAD_1, BASE_NEW])
    fake.add_commit(BASE_NEW, tree=TREE_2)
    _set_compare_merge(fake, head=HEAD_1, merged=MERGE_1)
    fake.set_compare(
        HEAD_1, MERGE_1, status="ahead", ahead_by=1, merge_base=HEAD_1
    )

    response = _confirm(client, setup.csrf, setup.task_id, MERGE_1)
    assert response.status_code == 201, response.text
    publication = response.json()["publication"]
    assert publication["state"] == "confirmed"
    assert publication["head_sha"] == HEAD_1
    assert publication["reviewed_head_sha"] == HEAD_1
    assert publication["merged_sha"] == MERGE_1
    assert publication["repo_full_name"] == "acme/widgets"
    assert publication["base_branch_snapshot"] == "main"
    assert publication["base_sha_at_create"] == MERGE_1
    assert publication["base_sha_at_confirm"] == MERGE_1
    assert publication["ancestry_proof"]["kind"] == "merge_commit"
    assert publication["ancestry_proof"]["merge_base_sha"] == HEAD_1
    with session_factory() as db:
        stored = db.execute(
            select(Publication).where(Publication.merged_sha == MERGE_1)
        ).scalar_one()
        assert stored.assignment_id is not None
        assert stored.spec_revision_id is not None


def test_squash_merge_with_equal_tree_is_accepted(
    client: TestClient, fake: FakeGitHub
):
    setup = _setup(client, fake, head_sha=HEAD_2)
    fake.add_commit(HEAD_2, tree=TREE_3)
    fake.add_commit(MERGE_2, tree=TREE_3, parents=[BASE_OLD])
    fake.add_commit(BASE_NEW, tree=TREE_3)
    _set_compare_merge(fake, head=HEAD_2, merged=MERGE_2)
    fake.set_compare(HEAD_2, MERGE_2, status="diverged", behind_by=1)

    response = _confirm(client, setup.csrf, setup.task_id, MERGE_2)
    assert response.status_code == 201, response.text
    publication = response.json()["publication"]
    assert publication["state"] == "confirmed"
    assert publication["ancestry_proof"]["kind"] == "tree_equivalent"


def test_merge_mismatch_is_rejected(client: TestClient, fake: FakeGitHub):
    setup = _setup(client, fake, head_sha=HEAD_3)
    fake.add_commit(HEAD_3, tree=TREE_4)
    fake.add_commit(MERGE_3, tree=TREE_5, parents=[BASE_OLD])
    fake.add_commit(BASE_NEW, tree=TREE_5)
    _set_compare_merge(fake, head=HEAD_3, merged=MERGE_3)
    fake.set_compare(HEAD_3, MERGE_3, status="diverged", behind_by=1)

    response = _confirm(client, setup.csrf, setup.task_id, MERGE_3)
    assert response.status_code == 409, response.text
    assert response.json()["reason_code"] == "merge_mismatch"


def test_stale_publication_does_not_unblock_a_new_submission(
    client: TestClient, fake: FakeGitHub
):
    setup = _setup(client, fake, head_sha=HEAD_1)
    fake.add_commit(HEAD_1, tree=TREE_1)
    fake.add_commit(MERGE_1, tree=TREE_2, parents=[HEAD_1, BASE_NEW])
    fake.add_commit(BASE_NEW, tree=TREE_2)
    _set_compare_merge(fake, head=HEAD_1, merged=MERGE_1)
    fake.set_compare(
        HEAD_1, MERGE_1, status="ahead", ahead_by=1, merge_base=HEAD_1
    )
    assert (
        _confirm(client, setup.csrf, setup.task_id, MERGE_1).status_code == 201
    )

    assert (
        _command(client, setup.csrf, setup.task_id, "request_changes", 5).status_code
        == 200
    )
    second = client.post(
        f"/api/v1/tasks/{setup.task_id}/submissions",
        json={
            "summary": "reworked",
            "payload": {"files": ["app.py"], "head_sha": HEAD_4},
        },
        headers={"X-CSRF-Token": setup.csrf},
    )
    assert second.status_code == 201, second.text
    second_submission = second.json()["submission"]["id"]
    assert (
        client.post(
            f"/api/v1/tasks/{setup.task_id}/evidence",
            json={
                "kind": "test",
                "uri_or_text": "pytest: passed",
                "submission_id": second_submission,
                "criterion": "unit-tests",
                "status": "passed",
            },
            headers={"X-CSRF-Token": setup.csrf},
        ).status_code
        == 201
    )
    assert (
        _command(client, setup.csrf, setup.task_id, "submit_review", 6).status_code
        == 200
    )
    _review(client.app, setup.task_id, second_submission)

    blocked = _approve(client, setup.csrf, setup.task_id, 7)
    assert blocked.status_code == 409, blocked.text
    assert blocked.json()["reason_code"] == "publication_required"


# --- A3: immutable binding -------------------------------------------------


def test_repository_change_moves_pending_publication_to_needs_attention(
    client: TestClient,
    fake: FakeGitHub,
    session_factory,
    settings: Settings,
):
    setup = _setup(client, fake, head_sha=HEAD_1)
    fake.add_commit(HEAD_1, tree=TREE_1)
    fake.add_commit(MERGE_1, tree=TREE_1)
    fake.add_commit(BASE_NEW, tree=TREE_1)
    fake.branches["main"] = MERGE_1
    fake.set_compare(MERGE_1, "main", status="behind")

    reported = _confirm(
        client, setup.csrf, setup.task_id, MERGE_1, await_merge=True
    )
    assert reported.status_code == 201, reported.text
    assert reported.json()["publication"]["state"] == "pending"
    calls_before = len(fake.calls)

    _bind(client, setup.csrf, setup.project_id, name="gadgets", token="new-destination", replace_token=True)
    _backdate(session_factory, setup.task_id)
    _tick(session_factory, settings)

    stored = _stored(session_factory, setup.task_id)
    assert stored["state"] == "needs_attention"
    assert stored["reconcile_error"] == "binding_changed"
    assert len(fake.calls) == calls_before
    assert (
        _event_count(session_factory, "publication.needs_attention", setup.task_id)
        == 1
    )


def test_base_branch_change_moves_pending_publication_to_needs_attention(
    client: TestClient,
    fake: FakeGitHub,
    session_factory,
    settings: Settings,
):
    setup = _setup(client, fake, head_sha=HEAD_1)
    fake.add_commit(HEAD_1, tree=TREE_1)
    fake.add_commit(MERGE_1, tree=TREE_1)
    fake.add_commit(BASE_NEW, tree=TREE_1)
    fake.branches["main"] = MERGE_1
    fake.set_compare(MERGE_1, "main", status="behind")
    assert (
        _confirm(
            client, setup.csrf, setup.task_id, MERGE_1, await_merge=True
        ).status_code
        == 201
    )
    calls_before = len(fake.calls)

    _bind(client, setup.csrf, setup.project_id, base_branch="develop", token=None)
    _backdate(session_factory, setup.task_id)
    _tick(session_factory, settings)

    stored = _stored(session_factory, setup.task_id)
    assert stored["state"] == "needs_attention"
    assert stored["reconcile_error"] == "binding_changed"
    assert len(fake.calls) == calls_before


def test_token_rotation_with_same_repository_keeps_polling(
    client: TestClient,
    fake: FakeGitHub,
    session_factory,
    settings: Settings,
):
    setup = _setup(client, fake, head_sha=MERGE_1)
    fake.add_commit(MERGE_1, tree=TREE_1)
    fake.add_commit(BASE_NEW, tree=TREE_1)
    fake.branches["main"] = MERGE_1
    fake.set_compare(MERGE_1, "main", status="behind")
    assert (
        _confirm(
            client, setup.csrf, setup.task_id, MERGE_1, await_merge=True
        ).status_code
        == 201
    )

    _bind(client, setup.csrf, setup.project_id, token="ghp_rotated-token", replace_token=True)
    fake.set_compare(MERGE_1, "main", status="ahead")
    _backdate(session_factory, setup.task_id)
    _tick(session_factory, settings)

    stored = _stored(session_factory, setup.task_id)
    assert stored["state"] == "confirmed"


# --- A4: bounded waiting ---------------------------------------------------


def test_deadline_moves_publication_to_needs_attention_without_network(
    client: TestClient,
    fake: FakeGitHub,
    session_factory,
    settings: Settings,
):
    setup = _setup(client, fake, head_sha=HEAD_1)
    fake.add_commit(HEAD_1, tree=TREE_1)
    fake.add_commit(MERGE_1, tree=TREE_1)
    fake.add_commit(BASE_NEW, tree=TREE_1)
    fake.branches["main"] = MERGE_1
    fake.set_compare(MERGE_1, "main", status="behind")
    assert (
        _confirm(
            client, setup.csrf, setup.task_id, MERGE_1, await_merge=True
        ).status_code
        == 201
    )

    _expire_publication(session_factory, setup.task_id)
    calls_before = len(fake.calls)
    _tick(session_factory, settings)

    stored = _stored(session_factory, setup.task_id)
    assert stored["state"] == "needs_attention"
    assert stored["reconcile_error"] == "merge_not_observed"
    assert len(fake.calls) == calls_before
    assert (
        _event_count(session_factory, "publication.needs_attention", setup.task_id)
        == 1
    )


def test_backoff_delays_the_next_poll(
    client: TestClient,
    fake: FakeGitHub,
    session_factory,
    settings: Settings,
):
    setup = _setup(client, fake, head_sha=HEAD_1)
    fake.add_commit(HEAD_1, tree=TREE_1)
    fake.add_commit(MERGE_1, tree=TREE_1)
    fake.add_commit(BASE_NEW, tree=TREE_1)
    fake.branches["main"] = MERGE_1
    fake.set_compare(MERGE_1, "main", status="behind")
    assert (
        _confirm(
            client, setup.csrf, setup.task_id, MERGE_1, await_merge=True
        ).status_code
        == 201
    )

    _tick(session_factory, settings)
    stored = _stored(session_factory, setup.task_id)
    assert stored["last_reconcile_at"] is not None

    immediate = _tick(session_factory, settings)
    assert immediate["publication_reconcile_jobs"] == 0

    _backdate(session_factory, setup.task_id)
    later = _tick(session_factory, settings)
    assert later["publication_reconcile_jobs"] == 1


def test_recheck_resets_the_publication_and_confirms_once(
    client: TestClient,
    fake: FakeGitHub,
    session_factory,
    settings: Settings,
):
    setup = _setup(client, fake, head_sha=HEAD_1)
    fake.add_commit(HEAD_1, tree=TREE_1)
    fake.add_commit(MERGE_1, tree=TREE_1)
    fake.add_commit(BASE_NEW, tree=TREE_1)
    fake.branches["main"] = MERGE_1
    fake.set_compare(MERGE_1, "main", status="behind")
    assert (
        _confirm(
            client, setup.csrf, setup.task_id, MERGE_1, await_merge=True
        ).status_code
        == 201
    )
    _set_state(session_factory, setup.task_id, "needs_attention")
    _expire_publication(session_factory, setup.task_id)

    short = client.post(
        f"/api/v1/tasks/{setup.task_id}/publication/recheck",
        json={"reason": "short"},
        headers={"X-CSRF-Token": setup.csrf},
    )
    assert short.status_code == 422, short.text

    fake.set_compare(MERGE_1, "main", status="ahead")
    fake.total_count = 1
    fake.check_runs = [
        {"name": "unit", "status": "completed", "conclusion": "success"}
    ]
    response = client.post(
        f"/api/v1/tasks/{setup.task_id}/publication/recheck",
        json={"reason": "retry after the merge was pushed"},
        headers={"X-CSRF-Token": setup.csrf},
    )
    assert response.status_code == 200, response.text
    publication = response.json()["publication"]
    assert publication["state"] == "confirmed"
    assert publication["reconcile_attempts"] == 0
    assert publication["deadline_at"] is not None


def test_recheck_requires_project_admin(client: TestClient, fake: FakeGitHub):
    setup = _setup(client, fake, head_sha=HEAD_1)
    fake.add_commit(HEAD_1, tree=TREE_1)
    fake.add_commit(MERGE_1, tree=TREE_1)
    fake.add_commit(BASE_NEW, tree=TREE_1)
    fake.branches["main"] = MERGE_1
    fake.set_compare(MERGE_1, "main", status="behind")
    assert (
        _confirm(
            client, setup.csrf, setup.task_id, MERGE_1, await_merge=True
        ).status_code
        == 201
    )

    with TestClient(client.app) as reviewer:
        csrf = _login(reviewer, email=MEMBER_EMAIL, password=MEMBER_PASSWORD)
        response = reviewer.post(
            f"/api/v1/tasks/{setup.task_id}/publication/recheck",
            json={"reason": "please retry the merge check"},
            headers={"X-CSRF-Token": csrf},
        )
    assert response.status_code == 403, response.text


def test_github_timeout_is_capped_at_ten_seconds(postgres_url: str, monkeypatch):
    # Exercise URL validation and the timeout cap without relying on external DNS.
    from app.services import gateway

    monkeypatch.setattr(gateway, "_resolve_addresses", lambda *_: ["8.8.8.8"])
    settings = Settings(
        database_url=postgres_url,
        app_secret_key="unit-test-secret-key-for-tz03-a",
        github_timeout_seconds=30,
    )
    binding = SimpleNamespace(
        api_base_url="https://api.github.com",
        token_encrypted=None,
    )
    assert github._Client(binding, settings, None).timeout <= 10


# --- A5: acceptance gate ---------------------------------------------------


def test_gate_is_skipped_without_binding_history(client: TestClient):
    setup = _setup(client, fake=None, bind=False)
    done = _approve(client, setup.csrf, setup.task_id)
    assert done.status_code == 200, done.text
    assert done.json()["task"]["state"] == "done"


def test_disabled_binding_history_still_requires_publication(
    client: TestClient, fake: FakeGitHub
):
    setup = _setup(client, fake)
    _bind(client, setup.csrf, setup.project_id, enabled=False, token=None)

    blocked = _approve(client, setup.csrf, setup.task_id)
    assert blocked.status_code == 409, blocked.text
    assert blocked.json()["reason_code"] == "publication_required"


def test_require_publication_false_disables_the_gate(
    client: TestClient, fake: FakeGitHub, session_factory
):
    setup = _setup(client, fake)
    _set_policy(
        session_factory,
        project_id=setup.project_id,
        created_by=setup.owner_id,
        rules={"require_publication": False},
    )

    done = _approve(client, setup.csrf, setup.task_id)
    assert done.status_code == 200, done.text


def test_unknown_checks_block_until_alternative_evidence(
    client: TestClient,
    fake: FakeGitHub,
    session_factory,
):
    setup = _setup(client, fake, head_sha=MERGE_1)
    fake.add_commit(MERGE_1, tree=TREE_1)
    fake.add_commit(BASE_NEW, tree=TREE_1)
    _set_compare_merge(fake, head=MERGE_1, merged=MERGE_1)
    fake.total_count = 0

    confirmed = _confirm(client, setup.csrf, setup.task_id, MERGE_1)
    assert confirmed.status_code == 201, confirmed.text
    assert confirmed.json()["publication"]["checks_state"] == "unknown"

    blocked = _approve(client, setup.csrf, setup.task_id)
    assert blocked.status_code == 409, blocked.text
    assert blocked.json()["reason_code"] == "checks_not_verified"

    _set_policy(
        session_factory,
        project_id=setup.project_id,
        created_by=setup.owner_id,
        rules={"publication_allow_manual_evidence": True},
    )
    evidence_id = _add_alternative_evidence(
        session_factory,
        task_id=setup.task_id,
        submission_id=setup.submission_id,
        reviewer_id=setup.reviewer_id,
    )

    done = _approve(client, setup.csrf, setup.task_id)
    assert done.status_code == 200, done.text
    fetched = client.get(f"/api/v1/tasks/{setup.task_id}/publication")
    alternative = fetched.json()["publication"]["checks_alternative_evidence"]
    assert alternative is not None
    assert alternative["id"] == str(evidence_id)


def test_failed_checks_are_not_overridden_by_alternative_evidence(
    client: TestClient,
    fake: FakeGitHub,
    session_factory,
):
    setup = _setup(client, fake, head_sha=MERGE_1)
    fake.add_commit(MERGE_1, tree=TREE_1)
    fake.add_commit(BASE_NEW, tree=TREE_1)
    _set_compare_merge(fake, head=MERGE_1, merged=MERGE_1)
    fake.total_count = 1
    fake.check_runs = [
        {"name": "lint", "status": "completed", "conclusion": "failure"}
    ]

    confirmed = _confirm(client, setup.csrf, setup.task_id, MERGE_1)
    assert confirmed.status_code == 201, confirmed.text
    assert confirmed.json()["publication"]["checks_state"] == "failure"

    _set_policy(
        session_factory,
        project_id=setup.project_id,
        created_by=setup.owner_id,
        rules={"publication_allow_manual_evidence": True},
    )
    _add_alternative_evidence(
        session_factory,
        task_id=setup.task_id,
        submission_id=setup.submission_id,
        reviewer_id=setup.reviewer_id,
    )

    blocked = _approve(client, setup.csrf, setup.task_id)
    assert blocked.status_code == 409, blocked.text
    assert blocked.json()["reason_code"] == "checks_failed"


def _set_policy(
    session_factory,
    *,
    project_id: str,
    created_by: str,
    rules: dict,
) -> None:
    with session_factory() as db:
        latest = db.execute(
            text(
                "SELECT coalesce(max(version), 0), "
                "(SELECT merge_policy FROM project_policy "
                " WHERE project_id = :pid ORDER BY version DESC LIMIT 1) "
                "FROM project_policy WHERE project_id = :pid"
            ),
            {"pid": project_id},
        ).one()
        version = int(latest[0]) + 1
        db.add(
            ProjectPolicy(
                id=uuid.uuid4(),
                project_id=project_id,
                version=version,
                rules=rules,
                merge_policy=latest[1] or "assisted",
                created_by=created_by,
            )
        )
        db.commit()


def _add_alternative_evidence(
    session_factory,
    *,
    task_id: str,
    submission_id: str,
    reviewer_id: str,
) -> uuid.UUID:
    evidence_id = uuid.uuid4()
    with session_factory() as db:
        db.add(
            Evidence(
                id=evidence_id,
                task_id=task_id,
                submission_id=submission_id,
                criterion=None,
                status="passed",
                source_kind="url",
                source_ref="https://ci.example.com/build/1",
                kind="manual",
                uri_or_text="reviewer verified the build manually",
                hash=None,
                created_by=reviewer_id,
            )
        )
        db.commit()
    return evidence_id
