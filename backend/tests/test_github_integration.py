"""Integration tests for the verified GitHub adapter (ТЗ-03 stage 3).

Requires a real PostgreSQL (``APPTREK_IT=1``). GitHub itself is a local
``httpx.MockTransport``; no request leaves the machine. The tests assert that a
claim is only accepted after an observed fact, that tokens never leak and that
the approval gate behaves as described in the task.
"""

import json
import pathlib

import httpx
import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text
from sqlalchemy.exc import DBAPIError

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

FAKE_BASE_URL = "http://127.0.0.1:9999"
TOKEN = "ghp_super-secret-token-abcd"
HEAD_SHA = "1111111111111111111111111111111111111111"
MERGED_SHA = "2222222222222222222222222222222222222222"


class FakeGitHub:
    """Deterministic stand-in for the GitHub REST endpoints we use."""

    def __init__(self) -> None:
        self.commits: dict[str, dict] = {}
        self.branches: dict[str, str] = {}
        self.compare_status = "ahead"
        self.ahead_by = 1
        self.behind_by = 0
        self.check_runs: list[dict] = []
        self.total_count = 0
        self.check_runs_status = 200
        self.check_runs_message = "Forbidden"
        self.check_runs_invalid_json = False
        self.actions_runs: list[dict] = []
        self.actions_total = 0
        self.actions_status = 200
        self.actions_invalid_json = False
        self.missing_commits: dict[str, str] = {}
        self.commit_invalid_json = False
        self.compare_422_message: str | None = None
        self.compare_invalid_json = False
        self.files = [{"filename": "app.py"}]
        self.protection: dict | None = None
        self.protection_status = 200
        self.authorization: str | None = None
        self.calls: list[str] = []

    def add_commit(self, sha: str, *, parents: list[str] | None = None) -> None:
        self.commits[sha] = {
            "sha": sha,
            "commit": {
                "message": "test commit",
                "author": {"date": "2026-12-13T00:00:00Z"},
            },
            "parents": [{"sha": parent} for parent in (parents or [])],
        }

    @staticmethod
    def _invalid_json() -> httpx.Response:
        return httpx.Response(
            200,
            content=b"<html>not json</html>",
            headers={"content-type": "application/json"},
        )

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.calls.append(str(request.url))
        self.authorization = request.headers.get("authorization")
        path = request.url.path
        if path.endswith("/check-runs"):
            if self.check_runs_status != 200:
                return httpx.Response(
                    self.check_runs_status,
                    json={"message": self.check_runs_message},
                )
            if self.check_runs_invalid_json:
                return self._invalid_json()
            return httpx.Response(
                200,
                json={
                    "total_count": self.total_count,
                    "check_runs": self.check_runs,
                },
            )
        if path.endswith("/actions/runs"):
            if self.actions_status != 200:
                return httpx.Response(
                    self.actions_status, json={"message": "Server Error"}
                )
            if self.actions_invalid_json:
                return self._invalid_json()
            return httpx.Response(
                200,
                json={
                    "total_count": self.actions_total,
                    "workflow_runs": self.actions_runs,
                },
            )
        if path.endswith("/protection"):
            if self.protection_status != 200:
                return httpx.Response(
                    self.protection_status, json={"message": "Forbidden"}
                )
            if self.protection is None:
                return httpx.Response(404, json={"message": "Not Found"})
            return httpx.Response(200, json=self.protection)
        if "/compare/" in path:
            if self.compare_422_message is not None:
                return httpx.Response(
                    422, json={"message": self.compare_422_message}
                )
            if self.compare_invalid_json:
                return self._invalid_json()
            return httpx.Response(
                200,
                json={
                    "status": self.compare_status,
                    "ahead_by": self.ahead_by,
                    "behind_by": self.behind_by,
                    "additions": 3,
                    "deletions": 1,
                    "files": self.files,
                },
            )
        if "/commits/" in path:
            sha = path.rsplit("/", 1)[-1]
            sha = self.branches.get(sha, sha)
            if sha in self.missing_commits:
                return httpx.Response(
                    422, json={"message": self.missing_commits[sha]}
                )
            if self.commit_invalid_json:
                return self._invalid_json()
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
                text(
                    "TRUNCATE TABLE "
                    "publication, git_fact, repository_binding, "
                    "repository_metadata, audit_event, login_attempt, "
                    "login_challenge, totp_backup_code, api_token, session, "
                    "invitation, membership, human_account, ai_profile, "
                    "task_event, evidence, approval, review, submission, "
                    "run, assignment, spec_revision, task, project_policy, "
                    "model_budget, model_run, colleague_revision, colleague, "
                    "model_config, model_provider, participant, project "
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
        app_secret_key="unit-test-secret-key-for-github",
        session_cookie_secure=False,
        trust_forwarded_for=True,
        argon2_time_cost=2,
        argon2_memory_cost=16384,
        argon2_parallelism=2,
        gateway_egress_allowlist="127.0.0.1:9999",
    )


@pytest.fixture
def fake() -> FakeGitHub:
    return FakeGitHub()


@pytest.fixture
def app(settings: Settings, fake: FakeGitHub):
    application = create_app(settings)
    application.state.github_transport = httpx.MockTransport(fake.handler)
    return application


@pytest.fixture
def client(app):
    with TestClient(app) as test_client:
        yield test_client


@pytest.fixture
def engine(postgres_url: str):
    db_engine = create_engine(postgres_url)
    yield db_engine
    db_engine.dispose()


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


def _create_participant(client: TestClient, csrf: str) -> str:
    response = client.post(
        "/api/v1/participants",
        json={
            "handle": MEMBER_HANDLE,
            "display_name": "Reviewer",
            "email": MEMBER_EMAIL,
            "password": MEMBER_PASSWORD,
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


def _add_member(
    client: TestClient, csrf: str, *, project_id: str, participant_id: str
) -> None:
    response = client.post(
        f"/api/v1/projects/{project_id}/members",
        json={"participant_id": participant_id, "role": "member"},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text


def _put_repository(
    client: TestClient,
    csrf: str,
    project_id: str,
    *,
    token: str | None = TOKEN,
    enabled: bool = True,
):
    return client.put(
        f"/api/v1/projects/{project_id}/repository",
        json={
            "owner": "acme",
            "name": "widgets",
            "base_branch": "main",
            "token": token,
            "api_base_url": FAKE_BASE_URL,
            "is_enabled": enabled,
        },
        headers={"X-CSRF-Token": csrf},
    )


def _bind(client: TestClient, csrf: str, project_id: str) -> dict:
    response = _put_repository(client, csrf, project_id)
    assert response.status_code == 200, response.text
    return response.json()["repository"]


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
        json={"command": command, "expected_version": expected_version, **extra},
        headers={"X-CSRF-Token": csrf},
    )


def _to_in_review(
    app,
    client: TestClient,
    csrf: str,
    *,
    project_id: str,
    owner_id: str,
    head: str | None = None,
) -> tuple[str, str]:
    task = _create_task(client, csrf, project_id=project_id)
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
        json={"summary": "implemented", "payload": {"files": ["app.py"], **({"head_sha": head} if head else {})}},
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
    assert (
        _command(client, csrf, task_id, "submit_review", 4).status_code == 200
    )
    reviewer_id = _create_participant(client, csrf)
    _add_member(
        client, csrf, project_id=project_id, participant_id=reviewer_id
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


def _confirm(
    client: TestClient,
    csrf: str,
    task_id: str,
    merged_sha: str = MERGED_SHA,
    *,
    manual: bool = False,
    reason: str | None = None,
):
    body = {"merged_sha": merged_sha, "manual": manual}
    if reason is not None:
        body["reason"] = reason
    return client.post(
        f"/api/v1/tasks/{task_id}/publication",
        json=body,
        headers={"X-CSRF-Token": csrf},
    )


def _facts(engine, project_id: str) -> list[dict]:
    with engine.begin() as connection:
        rows = connection.execute(
            text(
                "SELECT kind, subject, payload, ok, error_code FROM git_fact "
                "WHERE project_id = :pid ORDER BY fetched_at"
            ),
            {"pid": project_id},
        ).mappings()
        return [dict(row) for row in rows]


def test_binding_masks_token_and_test_endpoint_uses_it(
    client: TestClient, engine, fake: FakeGitHub
):
    csrf, _ = _bootstrap(client)
    project = _create_project(client, csrf)
    binding = _bind(client, csrf, project["id"])

    assert binding["token"] == "***"
    assert TOKEN not in json.dumps(binding)
    with engine.begin() as connection:
        stored = connection.execute(
            text(
                "SELECT token_encrypted FROM repository_binding "
                "WHERE project_id = :pid"
            ),
            {"pid": project["id"]},
        ).scalar_one()
    assert stored and TOKEN not in stored

    fake.add_commit(HEAD_SHA)
    fake.branches["main"] = HEAD_SHA
    response = client.post(
        f"/api/v1/projects/{project['id']}/repository/test",
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 200, response.text
    assert response.json()["ok"] is True
    assert response.json()["sha"] == HEAD_SHA
    assert fake.authorization == f"Bearer {TOKEN}"


def test_verify_records_facts_and_never_stores_token(
    client: TestClient, engine, fake: FakeGitHub
):
    csrf, _ = _bootstrap(client)
    project = _create_project(client, csrf)
    _bind(client, csrf, project["id"])
    fake.add_commit(
        HEAD_SHA, parents=["3333333333333333333333333333333333333333"]
    )
    fake.compare_status = "ahead"
    fake.ahead_by = 2
    fake.check_runs = [{"name": "unit", "status": "completed", "conclusion": "success"}]
    fake.total_count = 1
    fake.protection = {
        "required_status_checks": {"checks": [{"context": "unit"}]},
        "required_pull_request_reviews": {"required_approving_review_count": 1},
    }

    response = client.post(
        f"/api/v1/projects/{project['id']}/git/verify",
        json={"sha": HEAD_SHA},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["ok"] is True
    assert body["verify"]["contained_in_base"] is True
    assert body["verify"]["base_drift"] is True
    assert body["checks"]["state"] == "success"
    assert body["protection"]["weak_protection"] is False

    facts = _facts(engine, project["id"])
    kinds = {fact["kind"] for fact in facts}
    assert {"commit", "compare", "checks", "branch_protection"} <= kinds
    for fact in facts:
        assert TOKEN not in json.dumps(fact["payload"])


@pytest.mark.parametrize(
    "runs,total,expected",
    [
        ([], 0, "unknown"),
        ([{"name": "a", "status": "completed", "conclusion": "success"}], 1, "success"),
        ([{"name": "a", "status": "in_progress", "conclusion": None}], 1, "pending"),
        ([{"name": "a", "status": "completed", "conclusion": "failure"}], 1, "failure"),
    ],
)
def test_checks_state_mapping(
    client: TestClient, fake: FakeGitHub, runs, total, expected
):
    csrf, _ = _bootstrap(client)
    project = _create_project(client, csrf)
    _bind(client, csrf, project["id"])
    fake.add_commit(HEAD_SHA)
    fake.check_runs = runs
    fake.total_count = total

    response = client.post(
        f"/api/v1/projects/{project['id']}/git/verify",
        json={"sha": HEAD_SHA},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 200, response.text
    assert response.json()["checks"]["state"] == expected


def test_confirmed_publication_is_recorded_and_idempotent(
    client: TestClient, engine, fake: FakeGitHub
):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    _bind(client, csrf, project["id"])
    fake.add_commit(MERGED_SHA)
    fake.compare_status = "ahead"
    fake.ahead_by = 1
    fake.check_runs = [{"name": "unit", "status": "completed", "conclusion": "success"}]
    fake.total_count = 1
    task_id, _ = _to_in_review(
        client.app, client, csrf, project_id=project["id"], owner_id=owner_id
    )

    first = _confirm(client, csrf, task_id)
    assert first.status_code == 201, first.text
    publication = first.json()["publication"]
    assert publication["method"] == "github_confirmed"
    assert publication["checks_state"] == "success"
    assert publication["head_sha"] == MERGED_SHA

    second = _confirm(client, csrf, task_id)
    assert second.status_code == 201, second.text
    assert second.json()["created"] is False
    assert second.json()["publication"]["id"] == publication["id"]


def test_unobserved_merge_is_refused(client: TestClient, engine, fake: FakeGitHub):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    _bind(client, csrf, project["id"])
    fake.add_commit(MERGED_SHA)
    fake.compare_status = "behind"
    fake.ahead_by = 0
    fake.behind_by = 3
    task_id, _ = _to_in_review(
        client.app, client, csrf, project_id=project["id"], owner_id=owner_id
    )

    response = _confirm(client, csrf, task_id)
    assert response.status_code == 409, response.text
    assert response.json()["reason_code"] == "publication_not_observed"
    with engine.begin() as connection:
        count = connection.execute(
            text("SELECT count(*) FROM publication WHERE task_id = :tid"),
            {"tid": task_id},
        ).scalar_one()
    assert count == 0


def test_approve_requires_publication_and_manual_claim_does_not_unblock(
    client: TestClient, fake: FakeGitHub
):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    _bind(client, csrf, project["id"])
    task_id, _ = _to_in_review(
        client.app, client, csrf, project_id=project["id"], owner_id=owner_id
    )

    blocked = _command(client, csrf, task_id, "approve", 5)
    assert blocked.status_code == 409, blocked.text
    assert blocked.json()["reason_code"] == "publication_required"

    manual = _confirm(
        client,
        csrf,
        task_id,
        manual=True,
        reason="merged by hand in the protected branch",
    )
    assert manual.status_code == 201, manual.text
    publication = manual.json()["publication"]
    assert publication["method"] == "manual_claim"
    assert publication["checks_state"] == "unknown"
    assert publication["state"] == "claimed"
    assert manual.json()["reason_code"] == "publication_unverified"

    still_blocked = _command(client, csrf, task_id, "approve", 5)
    assert still_blocked.status_code == 409, still_blocked.text
    assert still_blocked.json()["reason_code"] == "publication_required"


def test_failed_checks_block_approval(client: TestClient, fake: FakeGitHub):
    csrf, owner_id = _bootstrap(client)
    project = _create_project(client, csrf)
    _bind(client, csrf, project["id"])
    fake.add_commit(MERGED_SHA)
    fake.compare_status = "ahead"
    fake.ahead_by = 1
    fake.check_runs = [{"name": "lint", "status": "completed", "conclusion": "failure"}]
    fake.total_count = 1
    task_id, _ = _to_in_review(
        client.app, client, csrf, project_id=project["id"], owner_id=owner_id
    )

    publication = _confirm(client, csrf, task_id)
    assert publication.status_code == 201, publication.text
    assert publication.json()["publication"]["checks_state"] == "failure"

    blocked = _command(client, csrf, task_id, "approve", 5)
    assert blocked.status_code == 409, blocked.text
    assert blocked.json()["reason_code"] == "checks_failed"
    assert any(reason["message"] == "lint" for reason in blocked.json()["reasons"])


def test_project_isolation_and_admin_requirement(client: TestClient):
    csrf, _ = _bootstrap(client)
    project = _create_project(client, csrf)
    other = _create_project(client, csrf, slug="beta")
    _bind(client, csrf, project["id"])

    member_id = _create_participant(client, csrf)

    with TestClient(client.app) as stranger_client:
        _login(
            stranger_client, email=MEMBER_EMAIL, password=MEMBER_PASSWORD
        )
        denied = stranger_client.get(
            f"/api/v1/projects/{project['id']}/repository"
        )
        assert denied.status_code == 404

    _add_member(client, csrf, project_id=project["id"], participant_id=member_id)
    _add_member(client, csrf, project_id=other["id"], participant_id=member_id)
    with TestClient(client.app) as member_client:
        member_csrf = _login(
            member_client, email=MEMBER_EMAIL, password=MEMBER_PASSWORD
        )
        forbidden = _put_repository(member_client, member_csrf, project["id"])
        assert forbidden.status_code == 403
        assert forbidden.json()["reason_code"] == "insufficient_role"


def test_git_fact_is_append_only(client: TestClient, engine, fake: FakeGitHub):
    csrf, _ = _bootstrap(client)
    project = _create_project(client, csrf)
    _bind(client, csrf, project["id"])
    fake.add_commit(HEAD_SHA)
    assert (
        client.post(
            f"/api/v1/projects/{project['id']}/git/verify",
            json={"sha": HEAD_SHA},
            headers={"X-CSRF-Token": csrf},
        ).status_code
        == 200
    )

    with engine.begin() as connection:
        fact_id = connection.execute(
            text("SELECT id FROM git_fact LIMIT 1")
        ).scalar_one()

    with pytest.raises(DBAPIError):
        with engine.begin() as connection:
            connection.execute(
                text("UPDATE git_fact SET ok = false WHERE id = :id"),
                {"id": fact_id},
            )
    with pytest.raises(DBAPIError):
        with engine.begin() as connection:
            connection.execute(
                text("DELETE FROM git_fact WHERE id = :id"),
                {"id": fact_id},
            )


# --- ТЗ-03 E: CI verdict through Actions, honest 422 -----------------------


def _verify(client: TestClient, csrf: str, project_id: str, sha: str):
    return client.post(
        f"/api/v1/projects/{project_id}/git/verify",
        json={"sha": sha},
        headers={"X-CSRF-Token": csrf},
    )


def _bound_project(client: TestClient, fake: FakeGitHub, *, commit: bool = True):
    csrf, _ = _bootstrap(client)
    project = _create_project(client, csrf)
    _bind(client, csrf, project["id"])
    if commit:
        fake.add_commit(HEAD_SHA)
    return csrf, project


def test_check_runs_403_falls_back_to_actions_success(
    client: TestClient, fake: FakeGitHub
):
    csrf, project = _bound_project(client, fake)
    fake.check_runs_status = 403
    fake.check_runs_message = (
        "Resource not accessible by personal access token"
    )
    fake.actions_runs = [
        {"name": "ci", "status": "completed", "conclusion": "success"}
    ]
    fake.actions_total = 1

    response = _verify(client, csrf, project["id"], HEAD_SHA)
    assert response.status_code == 200, response.text
    checks = response.json()["checks"]
    assert checks["state"] == "passed"
    assert checks["source"] == "actions"
    assert checks["failed_names"] == []


def test_check_runs_403_actions_failure_is_named(
    client: TestClient, fake: FakeGitHub
):
    csrf, project = _bound_project(client, fake)
    fake.check_runs_status = 403
    fake.actions_runs = [
        {"name": "ci", "status": "completed", "conclusion": "failure"}
    ]
    fake.actions_total = 1

    response = _verify(client, csrf, project["id"], HEAD_SHA)
    assert response.status_code == 200, response.text
    checks = response.json()["checks"]
    assert checks["state"] == "failed"
    assert checks["source"] == "actions"
    assert checks["failed_names"] == ["ci"]


def test_check_runs_403_actions_in_progress_is_pending(
    client: TestClient, fake: FakeGitHub
):
    csrf, project = _bound_project(client, fake)
    fake.check_runs_status = 403
    fake.actions_runs = [
        {"name": "ci", "status": "in_progress", "conclusion": None}
    ]
    fake.actions_total = 1

    response = _verify(client, csrf, project["id"], HEAD_SHA)
    assert response.status_code == 200, response.text
    checks = response.json()["checks"]
    assert checks["state"] == "pending"
    assert checks["source"] == "actions"


def test_check_runs_403_with_no_runs_is_absent_not_passed(
    client: TestClient, fake: FakeGitHub
):
    csrf, project = _bound_project(client, fake)
    fake.check_runs_status = 403
    fake.actions_runs = []
    fake.actions_total = 0

    response = _verify(client, csrf, project["id"], HEAD_SHA)
    assert response.status_code == 200, response.text
    checks = response.json()["checks"]
    assert checks["state"] == "absent"
    assert checks["state"] != "passed"
    assert checks["source"] == "actions"


def test_checks_api_success_does_not_call_actions(
    client: TestClient, fake: FakeGitHub
):
    csrf, project = _bound_project(client, fake)
    fake.check_runs = [
        {"name": "unit", "status": "completed", "conclusion": "success"}
    ]
    fake.total_count = 1

    response = _verify(client, csrf, project["id"], HEAD_SHA)
    assert response.status_code == 200, response.text
    checks = response.json()["checks"]
    assert checks["state"] == "success"
    assert checks["source"] == "checks"
    assert not any("/actions/runs" in url for url in fake.calls)


def test_manual_merge_policy_follows_ci_verdict(
    client: TestClient, fake: FakeGitHub
):
    csrf, project = _bound_project(client, fake)
    fake.check_runs_status = 403
    fake.protection = {
        "required_status_checks": {"checks": [{"context": "ci"}]},
        "required_pull_request_reviews": {"required_approving_review_count": 1},
    }

    def manual_merge(runs: list[dict], total: int) -> bool:
        fake.actions_runs = runs
        fake.actions_total = total
        response = _verify(client, csrf, project["id"], HEAD_SHA)
        assert response.status_code == 200, response.text
        return response.json()["manual_merge_required"]

    passed = manual_merge(
        [{"name": "ci", "status": "completed", "conclusion": "success"}], 1
    )
    pending = manual_merge(
        [{"name": "ci", "status": "in_progress", "conclusion": None}], 1
    )
    absent = manual_merge([], 0)

    assert passed is False
    assert pending is True
    assert absent is True


def test_branch_protection_403_stays_weak_and_manual(
    client: TestClient, fake: FakeGitHub
):
    csrf, project = _bound_project(client, fake)
    fake.check_runs_status = 403
    fake.actions_runs = [
        {"name": "ci", "status": "completed", "conclusion": "success"}
    ]
    fake.actions_total = 1
    fake.protection_status = 403

    response = _verify(client, csrf, project["id"], HEAD_SHA)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["checks"]["state"] == "passed"
    assert body["checks"]["source"] == "actions"
    assert body["protection"]["ok"] is False
    assert body["protection"]["error_code"] == "github_auth_failed"
    assert body["protection"]["weak_protection"] is True
    assert body["manual_merge_required"] is True


def test_422_no_commit_found_is_not_found(
    client: TestClient, fake: FakeGitHub
):
    csrf, project = _bound_project(client, fake, commit=False)
    fake.missing_commits[HEAD_SHA] = (
        "No commit found for SHA: " + HEAD_SHA
    )

    response = _verify(client, csrf, project["id"], HEAD_SHA)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["commit"]["error_code"] == "github_not_found"
    assert body["commit"]["exists"] is False
    assert body["error_code"] == "github_not_found"


def test_422_no_common_ancestor_on_compare_is_not_found(
    client: TestClient, fake: FakeGitHub
):
    csrf, project = _bound_project(client, fake)
    fake.compare_422_message = (
        "No common ancestor between " + HEAD_SHA + " and main"
    )

    response = _verify(client, csrf, project["id"], HEAD_SHA)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["compare"]["error_code"] == "github_not_found"
    assert body["error_code"] == "github_not_found"


def test_200_unreadable_json_stays_invalid_response(
    client: TestClient, fake: FakeGitHub
):
    csrf, project = _bound_project(client, fake)
    fake.commit_invalid_json = True

    response = _verify(client, csrf, project["id"], HEAD_SHA)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["commit"]["error_code"] == "github_invalid_response"


def test_review_comparison_uses_exact_forward_pair_and_reports_clipping(client, fake):
    csrf, owner = _bootstrap(client)
    project = _create_project(client, csrf)
    _bind(client, csrf, project["id"])
    task, submission = _to_in_review(
        client.app, client, csrf, project_id=project["id"], owner_id=owner, head=HEAD_SHA
    )
    header = {"X-CSRF-Token": csrf}
    fake.branches["main"] = MERGED_SHA
    fake.add_commit(MERGED_SHA)
    fake.add_commit(HEAD_SHA)
    fake.files = [{"filename": str(i)} for i in range(101)]
    path = f"/api/v1/tasks/{task}/submissions/{submission}/comparison"
    assert client.post(path).status_code == 403
    result = client.post(path, headers=header)
    assert result.status_code == 200, result.text
    data = result.json()
    assert data["base_sha"] == MERGED_SHA and data["head_sha"] == HEAD_SHA
    assert data["url"] is None  # do not leak a private instance to github.com
    assert data["compare"]["truncated"] and len(data["compare"]["files"]) == 100
    assert any(f"/compare/{MERGED_SHA}...{HEAD_SHA}" in call for call in fake.calls)
    assert any(f"/commits/{HEAD_SHA}/check-runs" in call for call in fake.calls)
    listed = client.get(f"/api/v1/tasks/{task}/submissions").json()["submissions"]
    assert listed[0]["evidence"][0]["criterion"] == "unit-tests"
    other = _create_task(client, csrf, project_id=project["id"], title="different")
    calls = len(fake.calls)
    assert client.post(path.replace(task, other["id"]), headers=header).status_code == 404
    assert len(fake.calls) == calls
    fake.commits[HEAD_SHA]["sha"] = MERGED_SHA
    assert client.post(path, headers=header).status_code == 409


def test_ci_evidence_only_from_exact_server_observation(client, fake):
    csrf, owner = _bootstrap(client)
    project = _create_project(client, csrf)
    _bind(client, csrf, project["id"])
    task = _create_task(client, csrf, project_id=project["id"])["id"]
    headers = {"X-CSRF-Token": csrf}
    assert _command(client, csrf, task, "plan", 1).status_code == 200
    assert _command(client, csrf, task, "start", 2, assignee_participant_id=owner).status_code == 200
    root = f"/api/v1/tasks/{task}"
    assert client.post(
        root + "/spec-revisions", headers=headers,
        json={"body": "CI required", "expected_version": 3,
              "criteria": [{"key": "unit", "title": "CI", "evidence_kind": "ci"}]},
    ).status_code == 201
    submission = client.post(
        root + "/submissions", headers=headers,
        json={"summary": "work", "payload": {"head_sha": HEAD_SHA}},
    ).json()["submission"]["id"]
    report = {"kind": "test", "uri_or_text": "local", "submission_id": submission,
              "criterion": "unit", "status": "passed"}
    for kind in ("ci", "github", "server", "adapter", "github_checks", "resolution", "publication"):
        rejected = client.post(root + "/evidence", headers=headers,
                               json={**report, "source_kind": kind})
        assert rejected.status_code == 422, rejected.text
    manual = client.post(root + "/evidence", headers=headers, json=report).json()["evidence"]
    assert not manual["verified_by_server"]
    assert _command(client, csrf, task, "submit_review", 4).status_code == 409
    url = f"{root}/submissions/{submission}/ci-evidence?criterion=unit"
    fake.total_count = 2
    fake.check_runs = [{"name": "a", "status": "completed", "conclusion": "success"}]
    partial = client.post(url, headers=headers)
    assert partial.status_code == 201, partial.text
    assert partial.json()["evidence"]["status"] == "not_run"
    assert _command(client, csrf, task, "submit_review", 4).status_code == 409
    fake.total_count = 1
    fake.check_runs[0]["conclusion"] = "failure"
    failed = client.post(url, headers=headers).json()["evidence"]
    assert failed["status"] == "failed"
    assert client.post(
        root + "/evidence/" + failed["id"] + "/resolve", headers=headers,
        json={"status": "passed", "reason": "manual resolution"},
    ).status_code == 409
    fake.check_runs[0]["conclusion"] = "success"
    passed = client.post(url, headers=headers).json()["evidence"]
    assert passed["verified_by_server"] and passed["status"] == "passed"
    assert passed["source_ref"] == HEAD_SHA and passed["supersedes_id"] == failed["id"]
    assert _command(client, csrf, task, "submit_review", 4).status_code == 200


def test_assignment_source_uses_server_base_and_rejects_rebinding(client, fake):
    import uuid

    csrf, owner = _bootstrap(client)
    project = _create_project(client, csrf)["id"]
    _bind(client, csrf, project)
    task = _create_task(client, csrf, project_id=project)["id"]
    assert _command(client, csrf, task, "plan", 1).status_code == 200
    assert _command(client, csrf, task, "start", 2, assignee_participant_id=owner).status_code == 200
    headers = {"X-CSRF-Token": csrf}
    spec = client.post(
        f"/api/v1/tasks/{task}/spec-revisions", headers=headers,
        json={"body": "use authorized base", "expected_version": 3,
              "criteria": [{"key": "docs", "title": "Check docs"}]},
    )
    assert spec.status_code == 201
    options = client.get(f"/api/v1/projects/{project}/token-options").json()
    assignment = options["assignments"][0]["id"]
    assert TOKEN not in str(options) and FAKE_BASE_URL not in str(options)

    def issue(fingerprint):
        return client.post(
            f"/api/v1/projects/{project}/tokens",
            headers={**headers, "Idempotency-Key": uuid.uuid4().hex},
            json={"name": "git", "assignment_id": assignment,
                  "scopes": ["assignment:claim", "assignment:read", "submission:write"],
                  "repository_fingerprint": fingerprint},
        )

    assert issue("0" * 64).status_code == 409
    fingerprint = options["repository"]["fingerprint"]
    assert issue(fingerprint).status_code == 409
    fake.add_commit(MERGED_SHA)
    fake.branches["main"] = MERGED_SHA
    response = issue(fingerprint)
    assert response.status_code == 201, response.text
    bearer = {"Authorization": "Bearer " + response.json()["raw_token"]}
    fake.branches["main"] = HEAD_SHA
    path = f"/api/v1/harness/assignments/{assignment}"
    detail = client.get(path, headers=bearer).json()["assignment"]
    assert detail["repository_snapshot"]["base_sha"] == MERGED_SHA
    assert TOKEN not in str(detail)
    claim = client.post(path + "/claim", headers={**bearer, "Idempotency-Key": uuid.uuid4().hex},
                        json={"version": 1})
    assert claim.status_code == 200, claim.text
    submitted = client.post(
        path + "/submissions", headers={**bearer, "Idempotency-Key": uuid.uuid4().hex},
        json={"branch": "feature/test", "version": 2, "head_sha": HEAD_SHA,
              "criteria": [{"key": "docs", "status": "passed"}]},
    )
    assert submitted.status_code == 201, submitted.text
    assert submitted.json()["submission"]["repository_snapshot"] == detail["repository_snapshot"]
    assert _put_repository(client, csrf, project, token=None, enabled=False).status_code == 200
    assert client.get(path, headers=bearer).status_code == 409


def test_colleague_bridge_to_independent_review(client, fake, tmp_path):
    import runpy
    import uuid

    bridge = runpy.run_path(str(BACKEND_DIR.parent / "scripts" / "colleague_bridge.py"))
    csrf, owner = _bootstrap(client)
    project = _create_project(client, csrf)["id"]
    _bind(client, csrf, project)
    fake.add_commit(MERGED_SHA)
    fake.branches["main"] = MERGED_SHA
    task = _create_task(client, csrf, project_id=project)["id"]
    headers = {"X-CSRF-Token": csrf}

    def issue(scopes, **extra):
        response = client.post(
            f"/api/v1/projects/{project}/tokens",
            headers={**headers, "Idempotency-Key": uuid.uuid4().hex},
            json={"name": "bridge", "scopes": scopes, **extra})
        assert response.status_code == 201, response.text
        token = response.json()["raw_token"]

        def request(route, body=None, key=None):
            path = "/api/v1/harness/" + route
            auth = {"Authorization": "Bearer " + token}
            result = (client.get(path, headers=auth) if body is None else
                      client.post(path, headers={**auth, "Idempotency-Key": key}, json=body))
            assert result.is_success, result.text
            return result.json()
        return request

    manager = issue(["coordination:read"])
    journal = bridge["Journal"](tmp_path / "bridge")
    bridge["wake"](manager, {"project": project}, journal)
    assert _command(client, csrf, task, "plan", 1).status_code == 200
    assert _command(client, csrf, task, "start", 2, assignee_participant_id=owner).status_code == 200
    assert client.post(f"/api/v1/tasks/{task}/spec-revisions", headers=headers,
                       json={"body": "fix docs", "expected_version": 3,
                             "criteria": [{"key": "docs", "title": "Check docs"}]}).status_code == 201
    options = client.get(f"/api/v1/projects/{project}/token-options").json()
    assignment = options["assignments"][0]["id"]
    fingerprint = options["repository"]["fingerprint"]
    api = issue(["assignment:claim", "assignment:read", "submission:write", "review:request"],
                assignment_id=assignment, repository_fingerprint=fingerprint)
    spec = api("assignments/" + assignment)["assignment"]["spec_revision"]["id"]
    cfg = dict(project=project, assignment=assignment, spec=spec, participant=owner,
               fingerprint=fingerprint, version=1, base_sha=MERGED_SHA, profile="model", enabled=True,
               gateway_budget_confirmed=True)
    calls = []

    def fixture_runner(config, attempt, data, heartbeat):
        assert b"fix docs" in data and TOKEN.encode() not in data
        calls.append(attempt)
        heartbeat()
        return {"patch_sha256": "b" * 64, "patch_bytes": 17}

    state = bridge["execute"](api, cfg, journal, fixture_runner)
    assert state["status"] == "patch_ready"
    assert bridge["execute"](api, cfg, journal, fixture_runner) == state
    assert len(calls) == 1
    receipt = dict(attempt_id=calls[0], patch_sha256="b" * 64, base_sha=MERGED_SHA,
                   branch="feature/apptrek-" + calls[0][:16], head_sha=HEAD_SHA,
                   criteria=[{"key": "docs", "status": "passed"}], evidence=[], request_review=True)
    with pytest.raises(ValueError):
        bridge["handoff"](api, cfg, journal, dict(receipt, base_sha=HEAD_SHA))
    final = bridge["handoff"](api, cfg, journal, receipt)
    assert final["status"] == "review_requested"
    for _ in range(2):
        bridge["wake"](manager, cfg, journal)
    events = [json.loads(p.read_bytes()) for p in (tmp_path / "bridge").glob("*.json")]
    assert sorted(e["role"] for e in events if "role" in e) == ["lead", "reviewer"]
    assert next(e for e in events if e.get("role") == "reviewer")["submission_id"] == final["submission_id"]


def test_token_requires_explicit_replacement(client, engine):
    csrf, _ = _bootstrap(client)
    project = _create_project(client, csrf)
    _bind(client, csrf, project["id"])
    url = f"/api/v1/projects/{project['id']}/repository"

    def update(**kw):
        fields = dict(owner="acme", name="widgets", base_branch="topic", api_base_url=FAKE_BASE_URL)
        return client.put(url, json={**fields, **kw}, headers={"X-CSRF-Token": csrf})

    def encrypted():
        with engine.begin() as conn:
            return conn.scalar(text("select token_encrypted from repository_binding where project_id=:p"),
                               {"p": project["id"]})

    before = encrypted()
    assert update(token="autofill").status_code == 422
    assert update(name="elsewhere").status_code == 422
    assert update(token=None).status_code == 200
    assert before and encrypted() == before
    assert update(token="replacement", replace_token=True).status_code == 200
    assert encrypted() and before != encrypted()
