"""Integration tests for ТЗ-03 F publication reconciliation.

A merge an executor reports is stored as a ``pending`` publication and verified
later by the worker through the adapter instead of trusting the request. Runs
against a real PostgreSQL (``APPTREK_IT=1``); GitHub is a local
``httpx.MockTransport`` so no request leaves the machine.
"""

import pathlib

import httpx
import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select, text
from sqlalchemy.orm import sessionmaker

from app import worker
from app.config import Settings
from app.main import create_app
from app.models.pipeline import Job
from app.models.repository import Publication
from app.services import publications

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
HEAD_SHA = "1111111111111111111111111111111111111111"
MERGED_SHA = "2222222222222222222222222222222222222222"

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
    """Minimal deterministic GitHub for the endpoints the adapter uses."""

    def __init__(self) -> None:
        self.commits: dict[str, dict] = {}
        self.compare_status = "ahead"
        self.check_runs: list[dict] = []
        self.total_count = 0
        self.missing_commits: dict[str, str] = {}
        self.protection: dict | None = None
        self.calls: list[str] = []

    def add_commit(self, sha: str) -> None:
        self.commits[sha] = {
            "sha": sha,
            "commit": {
                "message": "test commit",
                "author": {"date": "2026-12-13T00:00:00Z"},
            },
            "parents": [],
        }

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.calls.append(str(request.url))
        path = request.url.path
        if path.endswith("/check-runs"):
            return httpx.Response(
                200,
                json={"total_count": self.total_count, "check_runs": self.check_runs},
            )
        if path.endswith("/protection"):
            if self.protection is None:
                return httpx.Response(404, json={"message": "Not Found"})
            return httpx.Response(200, json=self.protection)
        if "/compare/" in path:
            return httpx.Response(
                200,
                json={
                    "status": self.compare_status,
                    "ahead_by": 1,
                    "behind_by": 0,
                    "additions": 3,
                    "deletions": 1,
                    "files": [{"filename": "app.py"}],
                },
            )
        if "/commits/" in path:
            sha = path.rsplit("/", 1)[-1]
            if sha in self.missing_commits:
                return httpx.Response(
                    422, json={"message": self.missing_commits[sha]}
                )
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
        app_secret_key="unit-test-secret-key-for-reconcile",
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


def _create_project(client: TestClient, csrf: str) -> dict:
    response = client.post(
        "/api/v1/projects",
        json={"slug": "alpha", "name": "Alpha"},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["project"]


def _bind(client: TestClient, csrf: str, project_id: str) -> None:
    response = client.put(
        f"/api/v1/projects/{project_id}/repository",
        json={
            "owner": "acme",
            "name": "widgets",
            "base_branch": "main",
            "token": TOKEN,
            "api_base_url": FAKE_BASE_URL,
            "is_enabled": True,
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


def _to_in_review(
    app, client: TestClient, csrf: str, *, project_id: str, owner_id: str
) -> tuple[str, str]:
    task = client.post(
        f"/api/v1/projects/{project_id}/tasks",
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
            "criteria": [
                {
                    "key": "unit-tests",
                    "title": "Unit tests pass",
                    "required": True,
                    "evidence_kind": "manual",
                }
            ],
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert spec.status_code == 201, spec.text
    submission = client.post(
        f"/api/v1/tasks/{task_id}/submissions",
        json={"summary": "implemented", "payload": {"files": ["app.py"]}},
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
            f"/api/v1/projects/{project_id}/members",
            json={"participant_id": reviewer_id, "role": "member"},
            headers={"X-CSRF-Token": csrf},
        ).status_code
        == 201
    )
    with TestClient(app) as reviewer:
        reviewer_csrf = _login(
            reviewer, email=MEMBER_EMAIL, password=MEMBER_PASSWORD
        )
        review = reviewer.post(
            f"/api/v1/tasks/{task_id}/reviews",
            json={"submission_id": submission_id, "verdict": "approve"},
            headers={"X-CSRF-Token": reviewer_csrf},
        )
        assert review.status_code == 201, review.text
    return task_id, submission_id


def _report_merge(client, csrf, task_id, *, await_merge: bool = True):
    return client.post(
        f"/api/v1/tasks/{task_id}/publication",
        json={
            "merged_sha": MERGED_SHA,
            "await_merge": await_merge,
        },
        headers={"X-CSRF-Token": csrf},
    )


def _prepare_pending(client, fake, settings) -> tuple[str, str]:
    """Return (csrf, task_id) with a pending publication for ``MERGED_SHA``."""

    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    _bind(client, csrf, project["id"])
    task_id, _ = _to_in_review(
        client.app, client, csrf, project_id=project["id"], owner_id=owner_id
    )
    # The merge exists on GitHub but is not contained in the base branch yet.
    fake.add_commit(MERGED_SHA)
    fake.compare_status = "behind"
    response = _report_merge(client, csrf, task_id, await_merge=True)
    assert response.status_code == 201, response.text
    publication = response.json()["publication"]
    assert publication["state"] == "pending"
    assert publication["confirmed_at"] is None
    return csrf, task_id


def _stored_publication(session_factory, task_id: str) -> Publication:
    with session_factory() as db:
        return db.execute(
            select(Publication).where(Publication.task_id == task_id)
        ).scalar_one()


def _backdate(session_factory, task_id: str) -> None:
    with session_factory() as db:
        db.execute(
            text(
                "UPDATE publication SET last_reconcile_at = "
                "now() - interval '10 minutes' WHERE task_id = :tid"
            ),
            {"tid": task_id},
        )
        db.commit()


def _event_count(session_factory, event_type: str, project_id: str) -> int:
    with session_factory() as db:
        return db.execute(
            text(
                "SELECT count(*) FROM outbox_event "
                "WHERE event_type = :et AND project_id = :pid"
            ),
            {"et": event_type, "pid": project_id},
        ).scalar_one()


def _project_id(session_factory, task_id: str) -> str:
    with session_factory() as db:
        return str(
            db.execute(
                select(Publication.project_id).where(
                    Publication.task_id == task_id
                )
            ).scalar_one()
        )


def _tick(session_factory, settings) -> dict[str, int]:
    return worker.run_once(
        session_factory, settings=settings, worker_id="w-reconcile"
    )


def test_pending_publication_is_confirmed_when_github_observes_merge(
    client: TestClient, fake: FakeGitHub, session_factory, settings
):
    _, task_id = _prepare_pending(client, fake, settings)
    project_id = _project_id(session_factory, task_id)

    # First tick: the merge is still behind, so nothing is confirmed and no
    # failure attempt is spent.
    _tick(session_factory, settings)
    stored = _stored_publication(session_factory, task_id)
    assert stored.state == "pending"
    assert stored.reconcile_attempts == 0
    assert stored.last_reconcile_at is not None
    assert _event_count(session_factory, "publication.confirmed", project_id) == 0

    # GitHub now contains the merge in main; the next due tick confirms it.
    fake.compare_status = "ahead"
    fake.check_runs = [
        {"name": "unit", "status": "completed", "conclusion": "success"}
    ]
    fake.total_count = 1
    _backdate(session_factory, task_id)
    _tick(session_factory, settings)

    stored = _stored_publication(session_factory, task_id)
    assert stored.state == "confirmed"
    assert stored.method == "github_confirmed"
    assert stored.checks_state == "success"
    assert stored.confirmed_at is not None
    assert stored.reconcile_error is None
    assert _event_count(session_factory, "publication.confirmed", project_id) == 1


def test_pending_publication_does_not_unblock_approval(
    client: TestClient, fake: FakeGitHub, session_factory, settings
):
    csrf, task_id = _prepare_pending(client, fake, settings)

    blocked = _command(client, csrf, task_id, "approve", 5)
    assert blocked.status_code == 409, blocked.text
    assert blocked.json()["reason_code"] == "publication_required"


def test_manual_claim_is_not_duplicated_by_poller(
    client: TestClient, fake: FakeGitHub, session_factory, settings
):
    csrf, task_id = _prepare_pending(client, fake, settings)
    project_id = _project_id(session_factory, task_id)

    manual = client.post(
        f"/api/v1/tasks/{task_id}/publication",
        json={
            "merged_sha": MERGED_SHA,
            "manual": True,
            "reason": "merged by hand in the protected branch",
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert manual.status_code == 201, manual.text
    claimed = manual.json()["publication"]
    assert claimed["state"] == "claimed"
    assert claimed["method"] == "manual_claim"
    assert _event_count(session_factory, "publication.confirmed", project_id) == 0

    # The poller is the only path that can confirm the claim, and it does so
    # exactly once even if it runs again.
    fake.compare_status = "ahead"
    _backdate(session_factory, task_id)
    _tick(session_factory, settings)

    stored = _stored_publication(session_factory, task_id)
    assert stored.state == "confirmed"
    assert stored.method == "github_confirmed"
    assert str(stored.id) == claimed["id"]
    assert _event_count(session_factory, "publication.confirmed", project_id) == 1

    _backdate(session_factory, task_id)
    _tick(session_factory, settings)
    again = _stored_publication(session_factory, task_id)
    assert again.state == "confirmed"
    assert _event_count(session_factory, "publication.confirmed", project_id) == 1


def test_transient_failures_exhaust_and_stop_polling(
    client: TestClient, fake: FakeGitHub, session_factory, postgres_url
):
    settings = Settings(
        database_url=postgres_url,
        app_secret_key="unit-test-secret-key-for-reconcile",
        session_cookie_secure=False,
        trust_forwarded_for=True,
        argon2_time_cost=2,
        argon2_memory_cost=16384,
        argon2_parallelism=2,
        gateway_egress_allowlist="127.0.0.1:9999",
        publication_poll_max_attempts=2,
    )
    _, task_id = _prepare_pending(client, fake, settings)
    project_id = _project_id(session_factory, task_id)

    # GitHub cannot find the commit: a transient adapter error.
    fake.commits.clear()
    fake.missing_commits[MERGED_SHA] = "No commit found for SHA: " + MERGED_SHA

    _tick(session_factory, settings)
    stored = _stored_publication(session_factory, task_id)
    assert stored.state == "pending"
    assert stored.reconcile_attempts == 1
    assert stored.reconcile_error == "github_not_found"

    _backdate(session_factory, task_id)
    _tick(session_factory, settings)
    stored = _stored_publication(session_factory, task_id)
    assert stored.state == "reconcile_failed"
    assert stored.reconcile_attempts == 2
    assert (
        _event_count(
            session_factory, "publication.reconcile_failed", project_id
        )
        == 1
    )

    # A failed publication is no longer polled: attempts stay frozen and no new
    # reconcile job is scheduled.
    _backdate(session_factory, task_id)
    counters = _tick(session_factory, settings)
    stored = _stored_publication(session_factory, task_id)
    assert stored.reconcile_attempts == 2
    assert counters["publication_reconcile_jobs"] == 0
    with session_factory() as db:
        active = db.execute(
            select(func.count())
            .select_from(Job)
            .where(
                Job.kind == "publication.reconcile",
                Job.status.in_(("pending", "running")),
            )
        ).scalar_one()
    assert active == 0


def test_polling_disabled_leaves_publication_pending(
    client: TestClient, fake: FakeGitHub, session_factory, postgres_url
):
    settings = Settings(
        database_url=postgres_url,
        app_secret_key="unit-test-secret-key-for-reconcile",
        session_cookie_secure=False,
        trust_forwarded_for=True,
        argon2_time_cost=2,
        argon2_memory_cost=16384,
        argon2_parallelism=2,
        gateway_egress_allowlist="127.0.0.1:9999",
        publication_poll_interval=0,
    )
    _, task_id = _prepare_pending(client, fake, settings)

    counters = _tick(session_factory, settings)
    assert counters["publication_reconcile_jobs"] == 0
    stored = _stored_publication(session_factory, task_id)
    assert stored.state == "pending"
    assert stored.last_reconcile_at is None
    with session_factory() as db:
        jobs = db.execute(
            select(func.count())
            .select_from(Job)
            .where(Job.kind == "publication.reconcile")
        ).scalar_one()
    assert jobs == 0
