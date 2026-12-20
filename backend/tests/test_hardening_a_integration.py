"""Integration tests for the ТЗ-02.1 hardening package A (A1–A9).

These tests require a real PostgreSQL database (``APPTREK_IT=1``).
"""

import json
import pathlib
import threading
import time
import uuid

import httpx
import pytest
import uvicorn
from alembic import command
from alembic.config import Config
from fastapi import HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select, text
from sqlalchemy.exc import IntegrityError
from starlette.datastructures import Headers
from starlette.requests import Request
from types import SimpleNamespace

from app.api.deps import client_ip
from app.api.v1.auth import _is_loopback_host, bootstrap
from app.models.human_account import HumanAccount
from app.api.v1.schemas import BootstrapRequest
from app.config import Settings
from app.main import _redacted_path, create_app
from app.security.totp import code_for_counter, current_counter

BACKEND_DIR = pathlib.Path(__file__).resolve().parents[1]

pytestmark = pytest.mark.integration

OWNER_EMAIL = "owner@example.com"
OWNER_PASSWORD = "correct horse battery staple"
OWNER_HANDLE = "owner"

TRUNCATE = (
    "TRUNCATE TABLE "
    "idempotency_key, job, outbox_event, audit_event, "
    "login_attempt, login_challenge, "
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
        app_secret_key="unit-test-secret-key-for-totp",
        session_cookie_secure=False,
        trust_forwarded_for=True,
        setup_token="setup-secret",
        totp_max_attempts=3,
        argon2_time_cost=2,
        argon2_memory_cost=16384,
        argon2_parallelism=2,
        sse_poll_interval_seconds=0.05,
        sse_heartbeat_seconds=30.0,
        worker_poll_interval_seconds=0.05,
    )


@pytest.fixture
def app(settings: Settings):
    return create_app(settings)


@pytest.fixture
def client(settings: Settings):
    test_app = create_app(settings)
    with TestClient(test_app) as test_client:
        yield test_client


@pytest.fixture
def engine(postgres_url: str):
    db_engine = create_engine(postgres_url)
    yield db_engine
    db_engine.dispose()


@pytest.fixture
def live_server(app):
    import socket

    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    config = uvicorn.Config(
        app, host="127.0.0.1", port=port, log_level="warning", lifespan="on"
    )
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 10
    while not server.started:
        assert time.monotonic() < deadline, "uvicorn did not start"
        time.sleep(0.05)
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        server.should_exit = True
        thread.join(timeout=10)


# --------------------------------------------------------------------------- helpers


def _bootstrap(client: TestClient) -> dict:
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
    return response.json()["participant"]


def _login(
    client: TestClient,
    *,
    email: str = OWNER_EMAIL,
    password: str = OWNER_PASSWORD,
    ip: str = "10.0.0.1",
):
    return client.post(
        "/api/v1/auth/login",
        json={"email": email, "password": password},
        headers={"X-Forwarded-For": ip},
    )


def _csrf(
    client: TestClient,
    *,
    email: str = OWNER_EMAIL,
    password: str = OWNER_PASSWORD,
    ip: str = "10.0.0.1",
) -> str:
    response = _login(client, email=email, password=password, ip=ip)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["totp_required"] is False, body
    return body["csrf_token"]


def _new_participant(
    client: TestClient, csrf: str, *, handle: str, email: str
) -> str:
    response = client.post(
        "/api/v1/participants",
        json={
            "handle": handle,
            "display_name": handle.title(),
            "email": email,
            "password": "another long password",
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["participant"]["id"]


def _new_project(client: TestClient, csrf: str, slug: str) -> str:
    response = client.post(
        "/api/v1/projects",
        json={"slug": slug, "name": slug.title()},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["project"]["id"]


def _add_member(
    client: TestClient, csrf: str, project_id: str, participant_id: str, role: str
):
    return client.post(
        f"/api/v1/projects/{project_id}/members",
        json={"participant_id": participant_id, "role": role},
        headers={"X-CSRF-Token": csrf},
    )


def _enable_totp(client: TestClient, csrf: str) -> str:
    enable = client.post(
        "/api/v1/auth/totp/enable", headers={"X-CSRF-Token": csrf}
    )
    assert enable.status_code == 200, enable.text
    secret = enable.json()["secret"]
    code = code_for_counter(secret, current_counter(time.time()))
    verify = client.post(
        "/api/v1/auth/totp/verify",
        json={"code": code},
        headers={"X-CSRF-Token": csrf},
    )
    assert verify.status_code == 200, verify.text
    return secret


def _code(secret: str) -> str:
    return code_for_counter(secret, current_counter(time.time()))


def _logout(client: TestClient, csrf: str) -> None:
    response = client.post(
        "/api/v1/auth/logout", headers={"X-CSRF-Token": csrf}
    )
    assert response.status_code == 200, response.text


def _totp_challenge(
    client: TestClient,
    *,
    ip: str,
    email: str = OWNER_EMAIL,
    password: str = OWNER_PASSWORD,
) -> str:
    response = _login(client, email=email, password=password, ip=ip)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["totp_required"] is True, body
    return body["challenge_id"]


def _membership_count(engine, project_id: str, participant_id: str) -> int:
    with engine.begin() as connection:
        return int(
            connection.execute(
                text(
                    "SELECT count(*) FROM membership "
                    "WHERE scope_kind = 'project' AND scope_id = :p "
                    "AND participant_id = :m AND archived_at IS NULL"
                ),
                {"p": project_id, "m": participant_id},
            ).scalar_one()
        )


# --------------------------------------------------------------------------- A1


def test_totp_invitation_shares_second_factor(client: TestClient, engine):
    _bootstrap(client)
    csrf = _csrf(client)
    project_id = _new_project(client, csrf, "alpha")

    invitee = TestClient(client.app)
    invitee_id = _new_participant(
        client, csrf, handle="invitee", email="invitee@example.com"
    )
    invitee_csrf = _csrf(
        invitee, email="invitee@example.com", password="another long password"
    )
    secret = _enable_totp(invitee, invitee_csrf)
    _logout(invitee, invitee_csrf)

    created = client.post(
        "/api/v1/invitations",
        json={
            "email": "invitee@example.com",
            "project_id": project_id,
            "role": "member",
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert created.status_code == 201, created.text
    invitation = created.json()

    accepted = invitee.post(
        f"/api/v1/invitations/{invitation['id']}/accept",
        json={
            "email": "invitee@example.com",
            "handle": "invitee",
            "display_name": "Invitee",
            "password": "another long password",
            "token": invitation["token"],
        },
    )
    assert accepted.status_code == 200, accepted.text
    body = accepted.json()
    assert body["totp_required"] is True
    assert body["deprecated"] is False
    assert _membership_count(engine, project_id, invitee_id) == 0

    wrong = invitee.post(
        f"/api/v1/invitations/{invitation['id']}/accept/totp",
        json={"challenge_id": body["challenge_id"], "code": "000000"},
    )
    assert wrong.status_code == 401, wrong.text

    right = invitee.post(
        f"/api/v1/invitations/{invitation['id']}/accept/totp",
        json={
            "challenge_id": body["challenge_id"],
            "code": _code(secret),
        },
    )
    assert right.status_code == 200, right.text
    assert right.json()["role"] == "member"
    assert _membership_count(engine, project_id, invitee_id) == 1

    with engine.begin() as connection:
        accepted_at = connection.execute(
            text("SELECT accepted_at FROM invitation WHERE id = :id"),
            {"id": invitation["id"]},
        ).scalar_one()
    assert accepted_at is not None

    replay = invitee.post(
        f"/api/v1/invitations/{invitation['id']}/accept",
        json={
            "email": "invitee@example.com",
            "handle": "invitee",
            "display_name": "Invitee",
            "password": "another long password",
            "token": invitation["token"],
        },
    )
    assert replay.status_code == 409, replay.text


# --------------------------------------------------------------------------- A4


def test_totp_attempt_limits_are_per_challenge_account_and_ip(
    client: TestClient, engine
):
    _bootstrap(client)
    csrf = _csrf(client)

    other = TestClient(client.app)
    _new_participant(client, csrf, handle="other", email="other@example.com")
    other_csrf = _csrf(
        other, email="other@example.com", password="another long password"
    )
    other_secret = _enable_totp(other, other_csrf)
    _logout(other, other_csrf)

    secret = _enable_totp(client, csrf)
    _logout(client, csrf)

    challenge_id = _totp_challenge(client, ip="10.4.0.1")
    for _ in range(3):
        wrong = client.post(
            "/api/v1/auth/login/totp",
            json={"challenge_id": challenge_id, "code": "000000"},
            headers={"X-Forwarded-For": "10.4.0.1"},
        )
        assert wrong.status_code == 401, wrong.text
    locked = client.post(
        "/api/v1/auth/login/totp",
        json={"challenge_id": challenge_id, "code": _code(secret)},
        headers={"X-Forwarded-For": "10.4.0.1"},
    )
    assert locked.status_code == 429, locked.text
    assert locked.headers.get("Retry-After")

    account_limited = _totp_challenge(client, ip="10.4.0.2")
    still_limited = client.post(
        "/api/v1/auth/login/totp",
        json={"challenge_id": account_limited, "code": _code(secret)},
        headers={"X-Forwarded-For": "10.4.0.2"},
    )
    assert still_limited.status_code == 429, still_limited.text

    with engine.begin() as connection:
        for _ in range(3):
            connection.execute(
                text(
                    "INSERT INTO login_attempt (id, email, ip, kind, success) "
                    "VALUES (:id, 'noise@example.com', '10.4.9.9', 'totp', false)"
                ),
                {"id": str(uuid.uuid4())},
            )

    ip_challenge = _totp_challenge(
        other,
        ip="10.4.9.9",
        email="other@example.com",
        password="another long password",
    )
    ip_limited = other.post(
        "/api/v1/auth/login/totp",
        json={"challenge_id": ip_challenge, "code": _code(other_secret)},
        headers={"X-Forwarded-For": "10.4.9.9"},
    )
    assert ip_limited.status_code == 429, ip_limited.text


# --------------------------------------------------------------------------- A2


def test_single_human_owner_transfer_and_immutability(
    client: TestClient, engine
):
    owner = _bootstrap(client)
    csrf = _csrf(client)
    project_id = _new_project(client, csrf, "beta")
    member_id = _new_participant(
        client, csrf, handle="member", email="member@example.com"
    )

    ai_id = str(uuid.uuid4())
    with engine.begin() as connection:
        connection.execute(
            text(
                "INSERT INTO participant "
                "(id, kind, handle, display_name, created_at, updated_at) "
                "VALUES (:id, 'ai', 'robot', 'Robot', now(), now())"
            ),
            {"id": ai_id},
        )

    ai_owner = _add_member(client, csrf, project_id, ai_id, "owner")
    assert ai_owner.status_code == 422, ai_owner.text
    assert ai_owner.json()["detail"] == "only a human may own a project"

    second_owner = _add_member(client, csrf, project_id, member_id, "owner")
    assert second_owner.status_code == 409, second_owner.text
    assert second_owner.json()["detail"] == "project already has an owner"

    assert _add_member(client, csrf, project_id, member_id, "admin").status_code == 201

    transfer = client.post(
        f"/api/v1/projects/{project_id}/owner-transfer",
        json={"participant_id": member_id},
        headers={"X-CSRF-Token": csrf},
    )
    assert transfer.status_code == 200, transfer.text
    assert transfer.json()["project"]["owner_participant_id"] == member_id

    remove_owner = client.delete(
        f"/api/v1/projects/{project_id}/members/{member_id}",
        headers={"X-CSRF-Token": csrf},
    )
    assert remove_owner.status_code == 403, remove_owner.text

    demote_owner = _add_member(client, csrf, project_id, member_id, "member")
    assert demote_owner.status_code == 403, demote_owner.text

    forbidden = client.post(
        f"/api/v1/projects/{project_id}/owner-transfer",
        json={"participant_id": owner["id"]},
        headers={"X-CSRF-Token": csrf},
    )
    assert forbidden.status_code == 403, forbidden.text
    assert forbidden.json()["reason_code"] == "owner_transfer_forbidden"

    already = _add_member(client, csrf, project_id, owner["id"], "owner")
    assert already.status_code == 409, already.text
    assert already.json()["detail"] == "project already has an owner"

    with pytest.raises(IntegrityError):
        with engine.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO membership "
                    "(id, participant_id, scope_kind, scope_id, role) "
                    "VALUES (:id, :participant, 'project', :project, 'owner')"
                ),
                {
                    "id": str(uuid.uuid4()),
                    "participant": ai_id,
                    "project": project_id,
                },
            )


# --------------------------------------------------------------------------- A3


def test_project_invitations_require_project_admin_and_role_ceiling(
    client: TestClient,
):
    owner = _bootstrap(client)
    csrf = _csrf(client)
    project_id = _new_project(client, csrf, "gamma")

    admin_id = _new_participant(
        client, csrf, handle="admin2", email="admin2@example.com"
    )
    member_id = _new_participant(
        client, csrf, handle="member2", email="member2@example.com"
    )
    assert _add_member(client, csrf, project_id, admin_id, "admin").status_code == 201
    assert _add_member(client, csrf, project_id, member_id, "member").status_code == 201

    admin = TestClient(client.app)
    admin_csrf = _csrf(
        admin, email="admin2@example.com", password="another long password"
    )

    above_own = admin.post(
        "/api/v1/invitations",
        json={
            "email": "nobody@example.com",
            "project_id": project_id,
            "role": "owner",
        },
        headers={"X-CSRF-Token": admin_csrf},
    )
    assert above_own.status_code == 422, above_own.text

    member = TestClient(client.app)
    member_csrf = _csrf(
        member, email="member2@example.com", password="another long password"
    )
    not_admin = member.post(
        "/api/v1/invitations",
        json={
            "email": "nobody@example.com",
            "project_id": project_id,
            "role": "member",
        },
        headers={"X-CSRF-Token": member_csrf},
    )
    assert not_admin.status_code == 403, not_admin.text

    project2 = _new_project(admin, admin_csrf, "delta")
    instance_admin_without_membership = client.post(
        "/api/v1/invitations",
        json={
            "email": "nobody@example.com",
            "project_id": project2,
            "role": "member",
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert instance_admin_without_membership.status_code == 403, (
        instance_admin_without_membership.text
    )

    pending = admin.post(
        "/api/v1/invitations",
        json={
            "email": "newbie@example.com",
            "project_id": project_id,
            "role": "admin",
        },
        headers={"X-CSRF-Token": admin_csrf},
    )
    assert pending.status_code == 201, pending.text

    demoted = _add_member(client, csrf, project_id, admin_id, "member")
    assert demoted.status_code == 201, demoted.text

    invitee = TestClient(client.app)
    blocked = invitee.post(
        f"/api/v1/invitations/{pending.json()['id']}/accept",
        json={
            "email": "newbie@example.com",
            "handle": "newbie",
            "display_name": "Newbie",
            "password": "another long password",
            "token": pending.json()["token"],
        },
    )
    assert blocked.status_code == 403, blocked.text
    assert owner["id"]  # owner exists and was not needed as inviter


# --------------------------------------------------------------------------- A5


def test_archive_participant_revokes_access_and_releases_tasks(
    client: TestClient, engine, app
):
    owner = _bootstrap(client)
    csrf = _csrf(client)
    project_id = _new_project(client, csrf, "epsilon")
    member_id = _new_participant(
        client, csrf, handle="leaver", email="leaver@example.com"
    )
    assert _add_member(client, csrf, project_id, member_id, "member").status_code == 201

    leaver = TestClient(client.app)
    leaver_csrf = _csrf(
        leaver, email="leaver@example.com", password="another long password"
    )
    token_response = leaver.post(
        "/api/v1/tokens",
        json={"name": "cli", "scopes": ["me:read"]},
        headers={"X-CSRF-Token": leaver_csrf},
    )
    assert token_response.status_code == 201, token_response.text
    raw_token = token_response.json()["token"]

    task = client.post(
        f"/api/v1/projects/{project_id}/tasks",
        json={"title": "Archive me"},
        headers={"X-CSRF-Token": csrf},
    )
    assert task.status_code == 201, task.text
    task_id = task.json()["task"]["id"]
    planned = client.post(
        f"/api/v1/tasks/{task_id}/commands",
        json={"command": "plan", "expected_version": 1},
        headers={"X-CSRF-Token": csrf},
    )
    assert planned.status_code == 200, planned.text
    started = client.post(
        f"/api/v1/tasks/{task_id}/commands",
        json={
            "command": "start",
            "expected_version": 2,
            "assignee_participant_id": member_id,
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert started.status_code == 200, started.text
    assert started.json()["task"]["state"] == "in_progress"

    archived = client.post(
        f"/api/v1/participants/{member_id}/archive",
        headers={"X-CSRF-Token": csrf},
    )
    assert archived.status_code == 200, archived.text

    refreshed = client.get(f"/api/v1/tasks/{task_id}")
    assert refreshed.status_code == 200, refreshed.text
    task_body = refreshed.json()["task"]
    assert task_body["state"] == "planned"
    assert task_body["assignee_participant_id"] is None
    assert task_body["version"] == 4

    with engine.begin() as connection:
        released = connection.execute(
            text(
                "SELECT count(*) FROM assignment "
                "WHERE task_id = :task AND released_at IS NOT NULL"
            ),
            {"task": task_id},
        ).scalar_one()
        assert released == 1
        kind = connection.execute(
            text(
                "SELECT command FROM task_event WHERE task_id = :task "
                "ORDER BY at DESC, id DESC LIMIT 1"
            ),
            {"task": task_id},
        ).scalar_one()
        assert kind == "unassign"
        token_revoked = connection.execute(
            text("SELECT revoked_at FROM api_token WHERE participant_id = :p"),
            {"p": member_id},
        ).scalar_one()
        assert token_revoked is not None

    assert leaver.get("/api/v1/auth/me").status_code == 401
    with TestClient(app) as bearer:
        response = bearer.get(
            "/api/v1/auth/me", headers={"Authorization": f"Bearer {raw_token}"}
        )
        assert response.status_code == 401, response.text
    assert _login(
        leaver, email="leaver@example.com", password="another long password"
    ).status_code == 401

    owner_archive = client.post(
        f"/api/v1/participants/{owner['id']}/archive",
        headers={"X-CSRF-Token": csrf},
    )
    assert owner_archive.status_code == 409, owner_archive.text
    assert owner_archive.json()["reason_code"] == "owner_is_required"


# --------------------------------------------------------------------------- A6


def _read_until_revoked(
    http: httpx.Client,
    base_url: str,
    opened: threading.Event,
    revoked: threading.Event,
    payloads: list[dict],
    errors: list[BaseException],
) -> None:
    current: dict[str, str] = {}
    try:
        with http.stream("GET", f"{base_url}/api/v1/events/stream") as response:
            assert response.status_code == 200, response.text
            opened.set()
            for line in response.iter_lines():
                if line == "":
                    if current.get("event") == "stream_revoked":
                        payloads.append(json.loads(current.get("data", "{}")))
                        revoked.set()
                        return
                    current = {}
                elif line.startswith(":"):
                    continue
                else:
                    field, _, value = line.partition(":")
                    if value.startswith(" "):
                        value = value[1:]
                    current[field.strip()] = value
    except BaseException as exc:  # noqa: BLE001 - surfaced by the test
        errors.append(exc)
        opened.set()


def test_sse_stream_revoked_when_membership_lost(
    client: TestClient, live_server: str
):
    _bootstrap(client)
    csrf = _csrf(client)
    project_id = _new_project(client, csrf, "zeta")
    member_id = _new_participant(
        client, csrf, handle="streamer", email="streamer@example.com"
    )
    assert _add_member(client, csrf, project_id, member_id, "member").status_code == 201

    http = httpx.Client(
        base_url=live_server, timeout=httpx.Timeout(10.0, read=None)
    )
    try:
        login = http.post(
            "/api/v1/auth/login",
            json={"email": "streamer@example.com", "password": "another long password"},
        )
        assert login.status_code == 200, login.text
        assert login.json()["totp_required"] is False

        opened = threading.Event()
        revoked = threading.Event()
        payloads: list[dict] = []
        errors: list[BaseException] = []
        thread = threading.Thread(
            target=_read_until_revoked,
            args=(http, live_server, opened, revoked, payloads, errors),
            daemon=True,
        )
        thread.start()
        assert opened.wait(5), "SSE stream did not open"

        removed = client.delete(
            f"/api/v1/projects/{project_id}/members/{member_id}",
            headers={"X-CSRF-Token": csrf},
        )
        assert removed.status_code == 200, removed.text

        assert revoked.wait(10), (payloads, errors)
        thread.join(timeout=10)
        assert not thread.is_alive()
        assert payloads == [{"reason": "access_revoked"}]
        assert not errors, errors
    finally:
        http.close()


# --------------------------------------------------------------------------- A7


def _fake_request(app, *, host: str, headers: dict[str, str] | None = None):
    pairs = [
        (key.encode("latin-1"), value.encode("latin-1"))
        for key, value in (headers or {}).items()
    ]
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": "/api/v1/auth/bootstrap",
        "raw_path": b"/api/v1/auth/bootstrap",
        "query_string": b"",
        "headers": pairs,
        "client": (host, 4444),
        "server": ("testserver", 80),
        "app": app,
    }
    return Request(scope)


def _bootstrap_body(handle: str, email: str) -> BootstrapRequest:
    return BootstrapRequest(
        handle=handle,
        display_name=handle.title(),
        email=email,
        password="bootstrap long password",
    )


def test_bootstrap_requires_loopback_or_setup_token(app, settings: Settings):
    remote = _fake_request(app, host="203.0.113.5")
    session = app.state.sessionmaker()
    try:
        with pytest.raises(HTTPException) as denied:
            bootstrap(
                _bootstrap_body("root", "root@example.com"), remote, session
            )
        assert denied.value.status_code == 403
    finally:
        session.close()

    allowed = _fake_request(
        app, host="203.0.113.5", headers={"x-setup-token": settings.setup_token}
    )
    session = app.state.sessionmaker()
    try:
        created = bootstrap(
            _bootstrap_body("root", "root@example.com"), allowed, session
        )
        assert created["participant"]["handle"] == "root"
    finally:
        session.close()

    loopback = _fake_request(app, host="127.0.0.1")
    session = app.state.sessionmaker()
    try:
        with pytest.raises(HTTPException) as existing:
            bootstrap(
                _bootstrap_body("second", "second@example.com"),
                loopback,
                session,
            )
        assert existing.value.status_code == 409
    finally:
        session.close()


def test_loopback_detection():
    assert _is_loopback_host("127.0.0.1")
    assert _is_loopback_host("127.42.0.9")
    assert _is_loopback_host("::1")
    assert _is_loopback_host("localhost")
    assert _is_loopback_host("testclient")
    assert not _is_loopback_host("203.0.113.5")
    assert not _is_loopback_host("")
    assert not _is_loopback_host(None)


def test_bootstrap_rejects_proxied_remote_client(client: TestClient):
    """Behind nginx the socket peer is the proxy, not the visitor.

    The loopback check must therefore read the effective client IP; otherwise
    every LAN visitor would look like localhost and could claim a fresh
    installation.
    """

    session_factory = client.app.state.sessionmaker
    session = session_factory()
    request = SimpleNamespace(
        client=SimpleNamespace(host="127.0.0.1"),
        headers=Headers({"x-forwarded-for": "198.51.100.10"}),
        app=client.app,
    )
    try:
        with pytest.raises(HTTPException) as denied:
            bootstrap(_bootstrap_body("owner", OWNER_EMAIL), request, session)
        assert denied.value.status_code == 403
        session.rollback()
        assert session.execute(select(HumanAccount.participant_id).limit(1)).first() is None
    finally:
        session.close()



def test_forwarded_for_only_trusted_from_configured_proxy(app, settings):
    """A client cannot spoof loopback by setting X-Forwarded-For itself."""

    untrusted = _fake_request(
        app, host="203.0.113.5", headers={"x-forwarded-for": "127.0.0.1"}
    )
    assert client_ip(untrusted) == "203.0.113.5"

    proxied = _fake_request(
        app, host="127.0.0.1", headers={"x-forwarded-for": "198.51.100.10"}
    )
    assert client_ip(proxied) == "198.51.100.10"

    settings.trusted_proxies = "10.0.0.0/8"
    still_untrusted = _fake_request(
        app, host="127.0.0.1", headers={"x-forwarded-for": "198.51.100.10"}
    )
    assert client_ip(still_untrusted) == "127.0.0.1"


# --------------------------------------------------------------------------- A8


def test_redacted_path_and_legacy_token_accept(client: TestClient):
    token_path = "/api/v1/invitations/inv_abcdef123456/accept"
    assert _redacted_path(token_path) == "/api/v1/invitations/<redacted>/accept"
    identifier = "3f1b6c9e-0f1a-4d1d-9f9c-2b8a4c6d8e0f"
    canonical = f"/api/v1/invitations/{identifier}/accept"
    assert _redacted_path(canonical) == canonical
    assert _redacted_path("/api/v1/health") == "/api/v1/health"

    _bootstrap(client)
    csrf = _csrf(client)
    project_id = _new_project(client, csrf, "eta")
    created = client.post(
        "/api/v1/invitations",
        json={
            "email": "legacy@example.com",
            "project_id": project_id,
            "role": "viewer",
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert created.status_code == 201, created.text
    token = created.json()["token"]

    accepted = client.post(
        f"/api/v1/invitations/{token}/accept",
        json={
            "email": "legacy@example.com",
            "handle": "legacy",
            "display_name": "Legacy",
            "password": "another long password",
        },
    )
    assert accepted.status_code == 200, accepted.text
    assert accepted.json()["deprecated"] is True
    assert accepted.json()["role"] == "viewer"


# --------------------------------------------------------------------------- A9


def test_idempotency_replay_is_denied_after_membership_loss(
    client: TestClient,
):
    _bootstrap(client)
    csrf = _csrf(client)
    project_id = _new_project(client, csrf, "theta")
    member_id = _new_participant(
        client, csrf, handle="replayer", email="replayer@example.com"
    )
    assert _add_member(client, csrf, project_id, member_id, "member").status_code == 201

    member = TestClient(client.app)
    member_csrf = _csrf(
        member, email="replayer@example.com", password="another long password"
    )
    payload = {"title": "Idempotent task"}
    headers = {
        "X-CSRF-Token": member_csrf,
        "Idempotency-Key": "hardening-a9-key",
    }
    first = member.post(
        f"/api/v1/projects/{project_id}/tasks", json=payload, headers=headers
    )
    assert first.status_code == 201, first.text

    removed = client.delete(
        f"/api/v1/projects/{project_id}/members/{member_id}",
        headers={"X-CSRF-Token": csrf},
    )
    assert removed.status_code == 200, removed.text

    replay = member.post(
        f"/api/v1/projects/{project_id}/tasks", json=payload, headers=headers
    )
    assert replay.status_code == 403, replay.text
    assert replay.json()["reason_code"] == "not_a_member"

    missing = member.post(
        f"/api/v1/projects/{uuid.uuid4()}/tasks", json=payload, headers=headers
    )
    assert missing.status_code == 404, missing.text
