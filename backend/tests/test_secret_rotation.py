"""Integration tests for APP_SECRET_KEY rotation and secret hygiene (CL-01).

These tests require a real PostgreSQL database (``APPTREK_IT=1``).
"""

import json
import os
import pathlib
import subprocess
import sys
import time
import uuid
from contextlib import contextmanager
from dataclasses import dataclass

import httpx
import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select, text

from app.api.v1.serializers import masked_api_key
from app.cli import rotate_secret
from app.config import Settings
from app.core.errors import DomainError
from app.db import build_engine, build_sessionmaker
from app.main import create_app
from app.models.gateway import ModelProvider
from app.models.repository import RepositoryBinding
from app.security.crypto import (
    SecretCipherError,
    decrypt_secret,
    encrypt_secret,
)
from app.security.totp import code_for_counter, current_counter
from app.services import github

BACKEND_DIR = pathlib.Path(__file__).resolve().parents[1]

pytestmark = pytest.mark.integration

OLD_KEY = "old-installation-secret-key"
NEW_KEY = "new-installation-secret-key"
UNKNOWN_KEY = "key-that-nobody-listed"
OWNER_EMAIL = "owner@example.com"
OWNER_PASSWORD = "correct horse battery staple"
OWNER_HANDLE = "owner"
PROVIDER_KEY = "sk-provider-key-wxyz1234"
REPO_TOKEN = "ghp_repository-token-abcd"
FAKE_BASE_URL = "http://127.0.0.1:9999"
HEAD_SHA = "abcdef1234567890"
SESSION_COOKIE = "at_session"
HARNESS_SCOPES = ["assignment:read", "assignment:claim"]

ROTATED = {"totp": 1, "provider_keys": 1, "repo_tokens": 1}
NOTHING = {"totp": 0, "provider_keys": 0, "repo_tokens": 0}

TRUNCATE = (
    "TRUNCATE TABLE "
    "plan_login, idempotency_key, job, outbox_event, audit_event, "
    "login_attempt, login_challenge, "
    "totp_backup_code, api_token, session, invitation, "
    "membership, human_account, ai_profile, "
    "task_vote, decision, proposal, message_revision, "
    "message, discussion, instance_settings, "
    "publication, git_fact, repository_binding, repository_metadata, "
    "task_event, evidence, approval, review, submission, "
    "run, assignment_blocker, assignment, spec_revision, "
    "task, project_policy, "
    "model_budget, model_run, "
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


# --------------------------------------------------------------------------- helpers


@dataclass
class Installed:
    """An installation whose secrets were all written under ``OLD_KEY``."""

    project_id: str
    provider_id: str
    totp_secret: str
    scoped_raw: str
    legacy_raw: str
    raw_session: str


@dataclass
class Stored:
    totp_secret: str
    provider_key: str
    repo_token: str


def _settings(postgres_url: str, *, key: str, previous: str = "") -> Settings:
    return Settings(
        database_url=postgres_url,
        app_secret_key=key,
        app_secret_previous_keys=previous,
        session_cookie_secure=False,
        trust_forwarded_for=True,
        argon2_time_cost=2,
        argon2_memory_cost=16384,
        argon2_parallelism=2,
        gateway_egress_allowlist="127.0.0.1:9999",
    )


def _rotating(postgres_url: str) -> Settings:
    """The new key is active, the former key is still listed for reading."""

    return _settings(postgres_url, key=NEW_KEY, previous=OLD_KEY)


class _FakeGitHub:
    def __init__(self) -> None:
        self.authorization: str | None = None

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.authorization = request.headers.get("authorization")
        return httpx.Response(
            200,
            json={
                "sha": HEAD_SHA,
                "commit": {
                    "message": "test commit",
                    "author": {"date": "2026-12-14T00:00:00Z"},
                },
                "parents": [],
            },
        )


class _FakeModel:
    def __init__(self) -> None:
        self.authorization: str | None = None

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.authorization = request.headers.get("authorization")
        if request.method == "GET":
            return httpx.Response(200, json={"data": [{"id": "test-model"}]})
        return httpx.Response(
            200,
            json={
                "model": "test-model",
                "choices": [
                    {"message": {"role": "assistant", "content": "hello!"}}
                ],
                "usage": {"prompt_tokens": 11, "completion_tokens": 5},
            },
        )


@contextmanager
def _client(
    settings: Settings,
    fake: _FakeGitHub | None = None,
    model: _FakeModel | None = None,
):
    app = create_app(settings)
    if fake is not None:
        app.state.github_transport = httpx.MockTransport(fake.handler)
    if model is not None:
        app.state.gateway_transport = httpx.MockTransport(model.handler)
    with TestClient(app) as test_client:
        yield test_client


def _totp_code(secret: str) -> str:
    return code_for_counter(secret, current_counter(time.time()))


def _csrf(csrf: str) -> dict:
    return {"X-CSRF-Token": csrf}


def _bearer(raw_token: str) -> dict:
    return {"Authorization": f"Bearer {raw_token}"}


def _me_status(client: TestClient, raw_token: str) -> int:
    """/auth/me with a bearer token: the generic lookup in ``api/deps.py``."""

    response = client.get("/api/v1/auth/me", headers=_bearer(raw_token))
    return response.status_code


def _pull_status(client: TestClient, raw_token: str) -> int:
    """Harness pull with a bearer token: the ``services/harness.py`` lookup."""

    response = client.get("/api/v1/harness/assignments", headers=_bearer(raw_token))
    return response.status_code


def _login_with_totp(client: TestClient, secret: str) -> str:
    first = client.post(
        "/api/v1/auth/login",
        json={"email": OWNER_EMAIL, "password": OWNER_PASSWORD},
    )
    assert first.status_code == 200, first.text
    assert first.json()["totp_required"] is True
    second = client.post(
        "/api/v1/auth/login/totp",
        json={
            "challenge_id": first.json()["challenge_id"],
            "code": _totp_code(secret),
        },
    )
    assert second.status_code == 200, second.text
    return second.json()["csrf_token"]


def _masked_provider_key(client: TestClient) -> str:
    listed = client.get("/api/v1/model-providers")
    assert listed.status_code == 200, listed.text
    return listed.json()["providers"][0]["masked_api_key"]


def _test_github(client: TestClient, csrf: str, project_id: str):
    return client.post(
        f"/api/v1/projects/{project_id}/repository/test", headers=_csrf(csrf)
    )


def _test_model(
    client: TestClient, csrf: str, provider_id: str, model: _FakeModel
):
    """Exercise the provider key the way a real model call does."""

    tested = client.post(
        f"/api/v1/model-providers/{provider_id}/test",
        json={},
        headers=_csrf(csrf),
    )
    assert tested.status_code == 200, tested.text
    assert tested.json()["ok"] is True, tested.text
    assert model.authorization == f"Bearer {PROVIDER_KEY}"


def _stored(postgres_url: str) -> Stored:
    engine = create_engine(postgres_url)
    try:
        with engine.begin() as connection:
            return Stored(
                totp_secret=connection.execute(
                    text("SELECT totp_secret FROM human_account")
                ).scalar_one(),
                provider_key=connection.execute(
                    text("SELECT api_key_encrypted FROM model_provider")
                ).scalar_one(),
                repo_token=connection.execute(
                    text("SELECT token_encrypted FROM repository_binding")
                ).scalar_one(),
            )
    finally:
        engine.dispose()


def _revoked_tokens(postgres_url: str) -> int:
    engine = create_engine(postgres_url)
    try:
        with engine.begin() as connection:
            return int(
                connection.execute(
                    text(
                        "SELECT count(*) FROM api_token "
                        "WHERE revoked_at IS NOT NULL"
                    )
                ).scalar_one()
            )
    finally:
        engine.dispose()


@contextmanager
def _session(postgres_url: str):
    engine = build_engine(postgres_url)
    try:
        with build_sessionmaker(engine)() as db:
            yield db
    finally:
        engine.dispose()


def _audit_actions(postgres_url: str, action: str) -> list[dict]:
    engine = create_engine(postgres_url)
    try:
        with engine.begin() as connection:
            rows = connection.execute(
                text(
                    "SELECT target_type, reason, details FROM audit_event "
                    "WHERE action = :action"
                ),
                {"action": action},
            ).mappings()
            return [dict(row) for row in rows]
    finally:
        engine.dispose()


def _use_cli_keys(monkeypatch, *, previous: str = OLD_KEY) -> None:
    monkeypatch.setenv("APP_SECRET_KEY", NEW_KEY)
    monkeypatch.setenv("APP_SECRET_PREVIOUS_KEYS", previous)


def _read_cli(capsys) -> tuple[dict, str]:
    """The JSON summary (empty when the CLI printed none) and all output."""

    captured = capsys.readouterr()
    output = captured.out + captured.err
    if not captured.out.strip():
        return {}, output
    return json.loads(captured.out.strip().splitlines()[-1]), output


def _assert_output_has_no_secrets(
    output: str, installed: Installed | None = None
) -> None:
    secrets = [OLD_KEY, NEW_KEY, PROVIDER_KEY, REPO_TOKEN]
    if installed is not None:
        secrets += [
            installed.totp_secret,
            installed.scoped_raw,
            installed.legacy_raw,
        ]
    for secret in secrets:
        assert secret
        assert secret not in output


@pytest.fixture
def installed(postgres_url: str) -> Installed:
    with _client(_settings(postgres_url, key=OLD_KEY)) as client:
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
        login = client.post(
            "/api/v1/auth/login",
            json={"email": OWNER_EMAIL, "password": OWNER_PASSWORD},
        )
        assert login.status_code == 200, login.text
        csrf = login.json()["csrf_token"]
        raw_session = client.cookies.get(SESSION_COOKIE)

        enable = client.post("/api/v1/auth/totp/enable", headers=_csrf(csrf))
        assert enable.status_code == 200, enable.text
        secret = enable.json()["secret"]
        confirmed = client.post(
            "/api/v1/auth/totp/verify",
            json={"code": _totp_code(secret)},
            headers=_csrf(csrf),
        )
        assert confirmed.status_code == 200, confirmed.text

        provider = client.post(
            "/api/v1/model-providers",
            json={
                "name": "Local",
                "base_url": f"{FAKE_BASE_URL}/v1",
                "api_key": PROVIDER_KEY,
            },
            headers=_csrf(csrf),
        )
        assert provider.status_code == 201, provider.text
        masked = provider.json()["provider"]["masked_api_key"]
        assert masked == f"***{PROVIDER_KEY[-4:]}"
        provider_id = provider.json()["provider"]["id"]

        project = client.post(
            "/api/v1/projects",
            json={"slug": "alpha", "name": "Alpha"},
            headers=_csrf(csrf),
        )
        assert project.status_code == 201, project.text
        project_id = project.json()["project"]["id"]

        binding = client.put(
            f"/api/v1/projects/{project_id}/repository",
            json={
                "owner": "acme",
                "name": "widgets",
                "base_branch": "main",
                "token": REPO_TOKEN,
                "api_base_url": FAKE_BASE_URL,
                "is_enabled": True,
            },
            headers=_csrf(csrf),
        )
        assert binding.status_code == 200, binding.text

        scoped = client.post(
            f"/api/v1/projects/{project_id}/tokens",
            json={
                "name": "harness",
                "scopes": HARNESS_SCOPES,
                "expires_in_days": 7,
            },
            headers={**_csrf(csrf), "Idempotency-Key": uuid.uuid4().hex},
        )
        assert scoped.status_code == 201, scoped.text

        legacy = client.post(
            "/api/v1/tokens",
            json={
                "name": "legacy",
                "scopes": ["tasks:read"],
                "expires_in_days": 7,
            },
            headers=_csrf(csrf),
        )
        assert legacy.status_code == 201, legacy.text

        scoped_raw = scoped.json()["raw_token"]
        assert _pull_status(client, scoped_raw) == 200

        return Installed(
            project_id=project_id,
            provider_id=provider_id,
            totp_secret=secret,
            scoped_raw=scoped_raw,
            legacy_raw=legacy.json()["token"],
            raw_session=raw_session,
        )


# --------------------------------------------------------------------------- tests


def test_settings_repr_and_str_do_not_disclose_secrets():
    settings = Settings(
        database_url=(
            "postgresql+psycopg://apptrek:db-password-value@127.0.0.1:5432/app"
        ),
        app_secret_key="app-secret-key-value",
        app_secret_previous_keys="previous-secret-key-value",
        setup_token="setup-token-value",
    )
    secrets = (
        "db-password-value",
        "app-secret-key-value",
        "previous-secret-key-value",
        "setup-token-value",
    )
    for rendered in (repr(settings), str(settings)):
        for secret in secrets:
            assert secret not in rendered
    assert settings.app_secret_key == "app-secret-key-value"
    assert settings.setup_token == "setup-token-value"


def test_former_key_keeps_everything_readable_until_rotation(
    postgres_url, installed
):
    fake = _FakeGitHub()
    model = _FakeModel()
    with _client(_rotating(postgres_url), fake, model) as client:
        assert _me_status(client, installed.scoped_raw) == 200
        assert _pull_status(client, installed.scoped_raw) == 200

        csrf = _login_with_totp(client, installed.totp_secret)
        assert _masked_provider_key(client) == f"***{PROVIDER_KEY[-4:]}"

        verified = client.post(
            "/api/v1/auth/totp/verify",
            json={"code": _totp_code(installed.totp_secret)},
            headers=_csrf(csrf),
        )
        assert verified.status_code == 200, verified.text

        _test_model(client, csrf, installed.provider_id, model)
        checked = _test_github(client, csrf, installed.project_id)
        assert checked.status_code == 200, checked.text
        assert checked.json()["ok"] is True
        assert fake.authorization == f"Bearer {REPO_TOKEN}"


def test_without_former_key_old_values_are_unreadable(postgres_url, installed):
    settings = _settings(postgres_url, key=NEW_KEY)
    with _client(settings) as client:
        assert _pull_status(client, installed.scoped_raw) == 401
        assert _me_status(client, installed.scoped_raw) == 401

    with _session(postgres_url) as db:
        provider = db.get(ModelProvider, uuid.UUID(installed.provider_id))
        assert masked_api_key(provider, settings) == "***"
        binding = db.execute(select(RepositoryBinding)).scalar_one()
        with pytest.raises(DomainError) as excinfo:
            github.test_access(
                db,
                binding,
                settings=settings,
                transport=httpx.MockTransport(_FakeGitHub().handler),
            )
    assert excinfo.value.status_code == 409
    assert excinfo.value.reason_code == "github_token_invalid"


def test_dry_run_changes_nothing(postgres_url, installed, monkeypatch, capsys):
    before = _stored(postgres_url)
    _use_cli_keys(monkeypatch)

    assert rotate_secret.main(["--dry-run"]) == 0
    summary, output = _read_cli(capsys)
    assert summary == {
        "dry_run": True,
        "checked": ROTATED,
        "undecryptable": NOTHING,
        "active_tokens": 2,
        "ok": True,
    }
    _assert_output_has_no_secrets(output, installed)

    assert _stored(postgres_url) == before
    assert _revoked_tokens(postgres_url) == 0
    assert decrypt_secret(OLD_KEY, before.repo_token) == REPO_TOKEN


def test_live_rotation_reencrypts_and_revokes(
    postgres_url, installed, monkeypatch, capsys
):
    before = _stored(postgres_url)
    _use_cli_keys(monkeypatch)

    assert rotate_secret.main([]) == 0
    summary, output = _read_cli(capsys)
    assert summary == {
        "dry_run": False,
        "rotated": ROTATED,
        "undecryptable": NOTHING,
        "revoked_tokens": 2,
        "committed": True,
        "verified": True,
    }
    _assert_output_has_no_secrets(output, installed)

    after = _stored(postgres_url)
    assert after != before
    assert decrypt_secret(NEW_KEY, after.totp_secret) == installed.totp_secret
    assert decrypt_secret(NEW_KEY, after.provider_key) == PROVIDER_KEY
    assert decrypt_secret(NEW_KEY, after.repo_token) == REPO_TOKEN
    for value in (after.totp_secret, after.provider_key, after.repo_token):
        with pytest.raises(SecretCipherError):
            decrypt_secret(OLD_KEY, value)
    assert _revoked_tokens(postgres_url) == 2

    audit = _audit_actions(postgres_url, "secret.rotate")
    assert len(audit) == 1
    assert audit[0]["details"] == {"rotated": ROTATED, "revoked_tokens": 2}
    revoked = _audit_actions(postgres_url, "token.revoke")
    assert len(revoked) == 2
    assert {row["reason"] for row in revoked} == {"secret_rotation"}

    fake = _FakeGitHub()
    model = _FakeModel()
    with _client(_settings(postgres_url, key=NEW_KEY), fake, model) as client:
        assert _pull_status(client, installed.scoped_raw) == 401
        assert _me_status(client, installed.scoped_raw) == 401
        assert _me_status(client, installed.legacy_raw) == 401

        csrf = _login_with_totp(client, installed.totp_secret)
        verified = client.post(
            "/api/v1/auth/totp/verify",
            json={"code": _totp_code(installed.totp_secret)},
            headers=_csrf(csrf),
        )
        assert verified.status_code == 200, verified.text

        assert _masked_provider_key(client) == f"***{PROVIDER_KEY[-4:]}"
        _test_model(client, csrf, installed.provider_id, model)
        checked = _test_github(client, csrf, installed.project_id)
        assert checked.status_code == 200, checked.text
        assert checked.json() == {
            "ok": True,
            "error_code": None,
            "branch": "main",
            "sha": HEAD_SHA,
        }
        assert fake.authorization == f"Bearer {REPO_TOKEN}"

        issued = client.post(
            f"/api/v1/projects/{installed.project_id}/tokens",
            json={
                "name": "harness-2",
                "scopes": HARNESS_SCOPES,
                "expires_in_days": 7,
            },
            headers={**_csrf(csrf), "Idempotency-Key": uuid.uuid4().hex},
        )
        assert issued.status_code == 201, issued.text
        assert _pull_status(client, issued.json()["raw_token"]) == 200


def test_existing_session_keeps_working_after_rotation(
    postgres_url, installed, monkeypatch
):
    _use_cli_keys(monkeypatch)
    assert rotate_secret.main([]) == 0

    with _client(_settings(postgres_url, key=NEW_KEY)) as client:
        client.cookies.set(SESSION_COOKIE, installed.raw_session)
        me = client.get("/api/v1/auth/me")
        assert me.status_code == 200, me.text

        logout = client.post(
            "/api/v1/auth/logout", headers=_csrf(me.json()["csrf_token"])
        )
        assert logout.status_code == 200, logout.text

        client.cookies.set(SESSION_COOKIE, installed.raw_session)
        assert client.get("/api/v1/auth/me").status_code == 401


def test_second_run_is_idempotent(
    postgres_url, installed, monkeypatch, capsys
):
    _use_cli_keys(monkeypatch)
    assert rotate_secret.main([]) == 0
    _read_cli(capsys)
    first = _stored(postgres_url)

    assert rotate_secret.main([]) == 0
    summary, output = _read_cli(capsys)
    assert summary["rotated"] == ROTATED
    assert summary["revoked_tokens"] == 0
    assert summary["verified"] is True
    _assert_output_has_no_secrets(output, installed)

    second = _stored(postgres_url)
    assert second != first
    assert decrypt_secret(NEW_KEY, second.totp_secret) == installed.totp_secret
    assert decrypt_secret(NEW_KEY, second.provider_key) == PROVIDER_KEY
    assert decrypt_secret(NEW_KEY, second.repo_token) == REPO_TOKEN

    capsys.readouterr()
    assert rotate_secret.main(["--dry-run"]) == 0
    summary, _ = _read_cli(capsys)
    assert summary["checked"] == ROTATED
    assert summary["undecryptable"] == NOTHING


def test_undecryptable_value_blocks_rotation(
    postgres_url, installed, monkeypatch, capsys
):
    orphan = encrypt_secret(UNKNOWN_KEY, "orphan-value")
    engine = create_engine(postgres_url)
    try:
        with engine.begin() as connection:
            connection.execute(
                text("UPDATE repository_binding SET token_encrypted = :value"),
                {"value": orphan},
            )
    finally:
        engine.dispose()
    before = _stored(postgres_url)
    _use_cli_keys(monkeypatch)

    assert rotate_secret.main(["--dry-run"]) == 1
    summary, output = _read_cli(capsys)
    assert summary["undecryptable"] == {
        "totp": 0,
        "provider_keys": 0,
        "repo_tokens": 1,
    }
    assert summary["ok"] is False
    _assert_output_has_no_secrets(output, installed)

    assert rotate_secret.main([]) == 1
    summary, output = _read_cli(capsys)
    assert summary["committed"] is False
    assert summary["verified"] is False
    assert summary["rotated"] == NOTHING
    assert summary["revoked_tokens"] == 0
    _assert_output_has_no_secrets(output, installed)
    assert _stored(postgres_url) == before
    assert _revoked_tokens(postgres_url) == 0

    _use_cli_keys(monkeypatch, previous=f" {OLD_KEY}, {UNKNOWN_KEY} ")
    assert rotate_secret.main([]) == 0
    summary, output = _read_cli(capsys)
    assert summary["verified"] is True
    _assert_output_has_no_secrets(output, installed)
    assert decrypt_secret(NEW_KEY, _stored(postgres_url).repo_token) == (
        "orphan-value"
    )


def test_cli_refuses_without_former_keys(
    monkeypatch, capsys, postgres_url, installed
):
    monkeypatch.setenv("APP_SECRET_KEY", NEW_KEY)
    monkeypatch.delenv("APP_SECRET_PREVIOUS_KEYS", raising=False)
    assert rotate_secret.main([]) == 2
    _, output = _read_cli(capsys)
    assert "APP_SECRET_PREVIOUS_KEYS" in output
    assert NEW_KEY not in output

    monkeypatch.setenv("APP_SECRET_PREVIOUS_KEYS", NEW_KEY)
    assert rotate_secret.main([]) == 2
    assert "APP_SECRET_PREVIOUS_KEYS" in _read_cli(capsys)[1]

    monkeypatch.setenv("APP_SECRET_KEY", "")
    monkeypatch.setenv("APP_SECRET_PREVIOUS_KEYS", OLD_KEY)
    assert rotate_secret.main([]) == 2
    assert "APP_SECRET_KEY" in _read_cli(capsys)[1]

    assert _revoked_tokens(postgres_url) == 0


def test_module_entrypoint_exits_with_code_2(postgres_url):
    env = {
        **os.environ,
        "APP_SECRET_KEY": NEW_KEY,
        "APP_SECRET_PREVIOUS_KEYS": "",
    }
    completed = subprocess.run(
        [sys.executable, "-m", "app.cli.rotate_secret"],
        cwd=BACKEND_DIR,
        env=env,
        capture_output=True,
        text=True,
        timeout=120,
    )
    assert completed.returncode == 2
    assert "APP_SECRET_PREVIOUS_KEYS" in completed.stderr
    assert NEW_KEY not in completed.stderr


def test_rotation_preserves_encrypted_siwc_grant(postgres_url, installed, monkeypatch, capsys):
    import uuid
    from app.models.diagnostics import PlanLogin
    from sqlalchemy.orm import Session

    engine = create_engine(postgres_url)
    project = uuid.uuid4()
    try:
        with Session(engine) as db:
            db.add(PlanLogin(project_id=project, owner_id=uuid.uuid4(),
                             credentials=encrypt_secret(OLD_KEY, "fixture-grant")))
            db.commit()
        _use_cli_keys(monkeypatch)
        assert rotate_secret.main([]) == 0
        summary, output = _read_cli(capsys)
        assert "fixture-grant" not in output
        assert summary["rotated"]["provider_keys"] == 2
        with Session(engine) as db:
            assert decrypt_secret(NEW_KEY, db.get(PlanLogin, project).credentials) == "fixture-grant"
    finally:
        engine.dispose()
