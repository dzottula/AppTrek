"""Integration tests for identity, authentication, membership, tokens and audit.

These tests require a real PostgreSQL database (``APPTREK_IT=1``).
"""

import json
import pathlib
import statistics
import time
import uuid

import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text

from app.config import Settings
from app.main import create_app
from app.security.totp import code_for_counter, current_counter

BACKEND_DIR = pathlib.Path(__file__).resolve().parents[1]

pytestmark = pytest.mark.integration

OWNER_EMAIL = "owner@example.com"
OWNER_PASSWORD = "correct horse battery staple"
OWNER_HANDLE = "owner"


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
                    "membership, human_account, ai_profile, model_budget, "
                    "model_run, colleague_revision, colleague, "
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
        app_secret_key="unit-test-secret-key-for-totp",
        session_cookie_secure=False,
        trust_forwarded_for=True,
        # Lower Argon2 cost keeps the suite fast while still exercising the
        # same Argon2id code path and library verification.
        argon2_time_cost=2,
        argon2_memory_cost=16384,
        argon2_parallelism=2,
    )


@pytest.fixture
def client(settings: Settings):
    app = create_app(settings)
    with TestClient(app) as test_client:
        yield test_client


@pytest.fixture
def engine(postgres_url: str):
    db_engine = create_engine(postgres_url)
    yield db_engine
    db_engine.dispose()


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
    return response.json()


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


def _seed_project(engine, *, slug: str | None = None) -> str:
    project_id = uuid.uuid4()
    with engine.begin() as connection:
        connection.execute(
            text(
                "INSERT INTO project (id, slug, name) "
                "VALUES (:id, :slug, :name)"
            ),
            {
                "id": project_id,
                "slug": slug or f"p-{uuid.uuid4().hex[:10]}",
                "name": "Seeded project",
            },
        )
    return str(project_id)


def _seed_membership(
    engine,
    *,
    participant_id: str,
    scope_kind: str,
    scope_id: str | None,
    role: str,
) -> None:
    with engine.begin() as connection:
        connection.execute(
            text(
                "INSERT INTO membership "
                "(id, participant_id, scope_kind, scope_id, role) "
                "VALUES (:id, :participant_id, :scope_kind, :scope_id, :role)"
            ),
            {
                "id": uuid.uuid4(),
                "participant_id": participant_id,
                "scope_kind": scope_kind,
                "scope_id": scope_id,
                "role": role,
            },
        )


def _csrf(client: TestClient) -> str:
    response = _login(client)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["totp_required"] is False
    return body["csrf_token"]


def test_bootstrap_is_one_time_and_stores_argon2id(client: TestClient, engine):
    _bootstrap(client)
    second = client.post(
        "/api/v1/auth/bootstrap",
        json={
            "handle": "second",
            "display_name": "Second",
            "email": "second@example.com",
            "password": OWNER_PASSWORD,
        },
    )
    assert second.status_code == 409

    with engine.connect() as connection:
        row = connection.execute(
            text("SELECT email, password_hash FROM human_account")
        ).all()
    assert len(row) == 1
    password_hash = row[0].password_hash
    assert password_hash.startswith("$argon2id$")
    assert OWNER_PASSWORD not in password_hash


def test_login_logout_and_session_revocation(client: TestClient, engine):
    _bootstrap(client)
    response = _login(client)
    assert response.status_code == 200
    csrf = response.json()["csrf_token"]
    set_cookie = response.headers.get("set-cookie", "")
    assert "at_session=" in set_cookie
    assert "HttpOnly" in set_cookie
    assert "SameSite=lax" in set_cookie

    me = client.get("/api/v1/auth/me")
    assert me.status_code == 200
    body = me.json()
    assert body["participant"]["handle"] == OWNER_HANDLE
    assert body["totp_enabled"] is False
    assert any(
        m["scope_kind"] == "instance" and m["role"] == "admin"
        for m in body["memberships"]
    )

    logout = client.post(
        "/api/v1/auth/logout", headers={"X-CSRF-Token": csrf}
    )
    assert logout.status_code == 200
    assert client.get("/api/v1/auth/me").status_code == 401

    # Fresh session, then revoke it server-side.
    assert _login(client).status_code == 200
    assert client.get("/api/v1/auth/me").status_code == 200
    with engine.begin() as connection:
        connection.execute(text("UPDATE session SET revoked_at = now()"))
    assert client.get("/api/v1/auth/me").status_code == 401


def test_csrf_required_for_cookie_mutations(client: TestClient):
    _bootstrap(client)
    csrf = _csrf(client)
    payload = {
        "handle": "newbie",
        "display_name": "Newbie",
        "email": "newbie@example.com",
        "password": "another long password",
    }

    missing = client.post("/api/v1/participants", json=payload)
    assert missing.status_code == 403

    wrong = client.post(
        "/api/v1/participants",
        json=payload,
        headers={"X-CSRF-Token": "not-the-token"},
    )
    assert wrong.status_code == 403

    ok = client.post(
        "/api/v1/participants",
        json=payload,
        headers={"X-CSRF-Token": csrf},
    )
    assert ok.status_code == 201, ok.text
    assert ok.json()["participant"]["handle"] == "newbie"


def test_logout_requires_csrf(client: TestClient):
    _bootstrap(client)
    login = _login(client)
    assert login.status_code == 200, login.text
    csrf = login.json()["csrf_token"]

    # Missing header: rejected and the session stays active.
    missing = client.post("/api/v1/auth/logout")
    assert missing.status_code == 403
    assert missing.json()["detail"] == "csrf token missing"
    assert client.get("/api/v1/auth/me").status_code == 200

    # A foreign token is rejected and the session stays active.
    wrong = client.post(
        "/api/v1/auth/logout", headers={"X-CSRF-Token": "not-the-token"}
    )
    assert wrong.status_code == 403
    assert wrong.json()["detail"] == "csrf token invalid"
    assert client.get("/api/v1/auth/me").status_code == 200

    # The correct token terminates the session.
    ok = client.post("/api/v1/auth/logout", headers={"X-CSRF-Token": csrf})
    assert ok.status_code == 200
    assert client.get("/api/v1/auth/me").status_code == 401


def test_totp_enable_login_backup_code_and_single_use(client: TestClient):
    _bootstrap(client)
    csrf = _csrf(client)

    enable = client.post(
        "/api/v1/auth/totp/enable", headers={"X-CSRF-Token": csrf}
    )
    assert enable.status_code == 200, enable.text
    enrollment = enable.json()
    secret = enrollment["secret"]
    backup_codes = enrollment["backup_codes"]
    assert enrollment["provisioning_uri"].startswith("otpauth://totp/")
    assert len(backup_codes) == 10

    code = code_for_counter(secret, current_counter(time.time()))
    verify = client.post(
        "/api/v1/auth/totp/verify",
        json={"code": code},
        headers={"X-CSRF-Token": csrf},
    )
    assert verify.status_code == 200, verify.text

    assert client.get("/api/v1/auth/me").json()["totp_enabled"] is True

    client.post("/api/v1/auth/logout", headers={"X-CSRF-Token": csrf})

    # Password login now yields a challenge.
    first = _login(client)
    assert first.status_code == 200
    challenge = first.json()
    assert challenge["totp_required"] is True
    challenge_id = challenge["challenge_id"]

    code = code_for_counter(secret, current_counter(time.time()))
    totp_login = client.post(
        "/api/v1/auth/login/totp",
        json={"challenge_id": challenge_id, "code": code},
    )
    assert totp_login.status_code == 200, totp_login.text
    assert totp_login.json()["totp_required"] is False
    client.post(
        "/api/v1/auth/logout",
        headers={"X-CSRF-Token": totp_login.json()["csrf_token"]},
    )

    # Backup code login works once.
    challenge = _login(client).json()
    backup_login = client.post(
        "/api/v1/auth/login/totp",
        json={"challenge_id": challenge["challenge_id"], "code": backup_codes[0]},
    )
    assert backup_login.status_code == 200, backup_login.text
    client.post(
        "/api/v1/auth/logout",
        headers={"X-CSRF-Token": backup_login.json()["csrf_token"]},
    )

    # Reusing the same backup code is rejected.
    challenge = _login(client).json()
    reused = client.post(
        "/api/v1/auth/login/totp",
        json={"challenge_id": challenge["challenge_id"], "code": backup_codes[0]},
    )
    assert reused.status_code == 401


def test_rate_limit_per_email_and_ip(client: TestClient):
    _bootstrap(client)
    for _ in range(10):
        response = _login(client, password="wrong password", ip="9.9.9.9")
        assert response.status_code == 401, response.text

    blocked = _login(client, password="wrong password", ip="9.9.9.9")
    assert blocked.status_code == 429
    assert blocked.headers.get("Retry-After")

    # A different IP is not affected.
    other_ip = _login(client, password=OWNER_PASSWORD, ip="8.8.8.8")
    assert other_ip.status_code == 200, other_ip.text


def test_project_membership_isolation(client: TestClient, engine):
    owner = _bootstrap(client)["participant"]
    owner_csrf = _csrf(client)
    created = client.post(
        "/api/v1/participants",
        json={
            "handle": "outsider",
            "display_name": "Outsider",
            "email": "outsider@example.com",
            "password": "outsider long password",
        },
        headers={"X-CSRF-Token": owner_csrf},
    )
    assert created.status_code == 201
    outsider_id = created.json()["participant"]["id"]

    project_a = _seed_project(engine)
    project_b = _seed_project(engine)

    # Instance administrator without project membership is denied.
    assert (
        client.get(f"/api/v1/projects/{project_a}/members").status_code == 403
    )
    assert (
        client.post(
            f"/api/v1/projects/{project_a}/members",
            json={"participant_id": outsider_id, "role": "member"},
            headers={"X-CSRF-Token": owner_csrf},
        ).status_code
        == 403
    )

    # A user without membership is denied too.
    client.post(
        "/api/v1/auth/logout", headers={"X-CSRF-Token": owner_csrf}
    )
    assert _login(
        client, email="outsider@example.com", password="outsider long password"
    ).status_code == 200
    assert (
        client.get(f"/api/v1/projects/{project_a}/members").status_code == 403
    )

    # Give the outsider ownership of project A only.
    _seed_membership(
        engine,
        participant_id=outsider_id,
        scope_kind="project",
        scope_id=project_a,
        role="owner",
    )
    assert client.get(f"/api/v1/projects/{project_a}/members").status_code == 200
    assert client.get(f"/api/v1/projects/{project_b}/members").status_code == 403


def test_project_member_reads_members_but_cannot_write(
    client: TestClient, engine
):
    owner = _bootstrap(client)["participant"]
    csrf = _csrf(client)
    project_id = _seed_project(engine)
    _seed_membership(
        engine,
        participant_id=owner["id"],
        scope_kind="project",
        scope_id=project_id,
        role="owner",
    )

    member = client.post(
        "/api/v1/participants",
        json={
            "handle": "projectmember",
            "display_name": "Project Member",
            "email": "projectmember@example.com",
            "password": "project member long password",
        },
        headers={"X-CSRF-Token": csrf},
    ).json()["participant"]
    added = client.post(
        f"/api/v1/projects/{project_id}/members",
        json={"participant_id": member["id"], "role": "member"},
        headers={"X-CSRF-Token": csrf},
    )
    assert added.status_code == 201, added.text

    client.post("/api/v1/auth/logout", headers={"X-CSRF-Token": csrf})
    login = _login(
        client,
        email="projectmember@example.com",
        password="project member long password",
    )
    assert login.status_code == 200, login.text
    member_csrf = login.json()["csrf_token"]

    listed = client.get(f"/api/v1/projects/{project_id}/members")
    assert listed.status_code == 200, listed.text
    member_ids = {row["participant_id"] for row in listed.json()["members"]}
    assert member["id"] in member_ids and owner["id"] in member_ids

    write = client.post(
        f"/api/v1/projects/{project_id}/members",
        json={"participant_id": owner["id"], "role": "viewer"},
        headers={"X-CSRF-Token": member_csrf},
    )
    assert write.status_code == 403
    removed = client.delete(
        f"/api/v1/projects/{project_id}/members/{owner['id']}",
        headers={"X-CSRF-Token": member_csrf},
    )
    assert removed.status_code == 403


def test_scoped_tokens_bearer_revocation_and_membership_loss(
    client: TestClient, engine
):
    owner = _bootstrap(client)["participant"]
    owner_id = owner["id"]
    csrf = _csrf(client)
    project_id = _seed_project(engine)
    _seed_membership(
        engine,
        participant_id=owner_id,
        scope_kind="project",
        scope_id=project_id,
        role="owner",
    )

    created = client.post(
        "/api/v1/tokens",
        json={"name": "ci", "scopes": ["projects:members:read"]},
        headers={"X-CSRF-Token": csrf},
    )
    assert created.status_code == 201, created.text
    token_body = created.json()
    raw_token = token_body["token"]
    token_id = token_body["id"]

    bearer = {"Authorization": f"Bearer {raw_token}"}
    assert (
        client.get(f"/api/v1/projects/{project_id}/members", headers=bearer).status_code
        == 200
    )

    assert client.get("/api/v1/auth/sessions", headers=bearer).status_code == 403
    assert client.post("/api/v1/auth/totp/enable", headers=bearer).status_code == 403
    assert client.post("/api/v1/auth/password", headers=bearer, json={
        "current_password": OWNER_PASSWORD, "new_password": "fixture-only"
    }).status_code == 403
    # Revocation immediately removes access.
    revoke = client.delete(
        f"/api/v1/tokens/{token_id}", headers={"X-CSRF-Token": csrf}
    )
    assert revoke.status_code == 200
    assert (
        client.get(f"/api/v1/projects/{project_id}/members", headers=bearer).status_code
        == 401
    )

    # A bearer token without CSRF can perform an authorised write.
    write_token = client.post(
        "/api/v1/tokens",
        json={"name": "ci-write", "scopes": ["projects:members:write"]},
        headers={"X-CSRF-Token": csrf},
    ).json()["token"]
    participant = client.post(
        "/api/v1/participants",
        json={
            "handle": "member1",
            "display_name": "Member One",
            "email": "member1@example.com",
            "password": "member one long password",
        },
        headers={"X-CSRF-Token": csrf},
    ).json()["participant"]
    added = client.post(
        f"/api/v1/projects/{project_id}/members",
        json={"participant_id": participant["id"], "role": "member"},
        headers={"Authorization": f"Bearer {write_token}"},
    )
    assert added.status_code == 201, added.text

    # Losing membership closes access even for a still-valid token.
    read_token = client.post(
        "/api/v1/tokens",
        json={"name": "ci-read", "scopes": ["projects:members:read"]},
        headers={"X-CSRF-Token": csrf},
    ).json()["token"]
    read_headers = {"Authorization": f"Bearer {read_token}"}
    assert (
        client.get(f"/api/v1/projects/{project_id}/members", headers=read_headers).status_code
        == 200
    )
    # The owner cannot be removed directly; ownership must be transferred.
    protected = client.delete(
        f"/api/v1/projects/{project_id}/members/{owner_id}",
        headers={"X-CSRF-Token": csrf},
    )
    assert protected.status_code == 403
    # Simulate membership loss through an out-of-band administrative action;
    # the still-valid token must immediately lose access.
    with engine.begin() as connection:
        connection.execute(
            text(
                "UPDATE membership SET archived_at = now() "
                "WHERE participant_id = :pid AND scope_kind = 'project' "
                "AND scope_id = :project"
            ),
            {"pid": owner_id, "project": project_id},
        )
    assert (
        client.get(f"/api/v1/projects/{project_id}/members", headers=read_headers).status_code
        == 403
    )


def test_invitations_single_use_expiry_and_email_binding(
    client: TestClient, engine
):
    owner_id = _bootstrap(client)["participant"]["id"]
    csrf = _csrf(client)
    project_id = _seed_project(engine)
    _seed_membership(
        engine,
        participant_id=owner_id,
        scope_kind="project",
        scope_id=project_id,
        role="owner",
    )

    def _invite(email: str) -> dict:
        response = client.post(
            "/api/v1/invitations",
            json={"email": email, "project_id": project_id, "role": "member"},
            headers={"X-CSRF-Token": csrf},
        )
        assert response.status_code == 201, response.text
        return response.json()

    accept_payload = {
        "handle": "invitee",
        "display_name": "Invitee",
        "password": "invitee long password",
    }

    # Wrong email.
    invitation = _invite("invitee@example.com")
    wrong_email = client.post(
        f"/api/v1/invitations/{invitation['token']}/accept",
        json={**accept_payload, "email": "someone@example.com"},
    )
    assert wrong_email.status_code == 403

    # Expired invitation.
    expired = _invite("expired@example.com")
    with engine.begin() as connection:
        connection.execute(
            text("UPDATE invitation SET expires_at = now() - interval '1 hour'")
        )
    expired_response = client.post(
        f"/api/v1/invitations/{expired['token']}/accept",
        json={**accept_payload, "email": "expired@example.com"},
    )
    assert expired_response.status_code == 400

    # Successful acceptance, then reuse is rejected.
    valid = _invite("invitee@example.com")
    accepted = client.post(
        f"/api/v1/invitations/{valid['token']}/accept",
        json={**accept_payload, "email": "invitee@example.com"},
    )
    assert accepted.status_code == 200, accepted.text
    participant_id = accepted.json()["participant"]["id"]

    with engine.connect() as connection:
        membership = connection.execute(
            text(
                "SELECT role FROM membership WHERE participant_id = :pid "
                "AND scope_kind = 'project' AND scope_id = :project"
            ),
            {"pid": participant_id, "project": project_id},
        ).scalar_one()
    assert membership == "member"

    reused = client.post(
        f"/api/v1/invitations/{valid['token']}/accept",
        json={
            "email": "invitee@example.com",
            "handle": "invitee2",
            "display_name": "Invitee Two",
            "password": "invitee two long password",
        },
    )
    assert reused.status_code == 409


def test_invitation_accept_existing_account_needs_only_password(
    client: TestClient, engine
):
    owner = _bootstrap(client)["participant"]
    csrf = _csrf(client)
    project_id = _seed_project(engine)
    _seed_membership(
        engine,
        participant_id=owner["id"],
        scope_kind="project",
        scope_id=project_id,
        role="owner",
    )

    existing = client.post(
        "/api/v1/participants",
        json={
            "handle": "existinguser",
            "display_name": "Existing User",
            "email": "existing@example.com",
            "password": "existing long password",
        },
        headers={"X-CSRF-Token": csrf},
    ).json()["participant"]

    invitation = client.post(
        "/api/v1/invitations",
        json={
            "email": "existing@example.com",
            "project_id": project_id,
            "role": "member",
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert invitation.status_code == 201, invitation.text
    token_body = invitation.json()

    accepted = client.post(
        f"/api/v1/invitations/{token_body['id']}/accept",
        json={
            "email": "existing@example.com",
            "password": "existing long password",
            "token": token_body["token"],
        },
    )
    assert accepted.status_code == 200, accepted.text
    assert accepted.json()["participant"]["id"] == existing["id"]

    with engine.connect() as connection:
        role = connection.execute(
            text(
                "SELECT role FROM membership WHERE participant_id = :pid "
                "AND scope_kind = 'project' AND scope_id = :project"
            ),
            {"pid": existing["id"], "project": project_id},
        ).scalar_one()
    assert role == "member"


def test_invitation_accept_new_account_requires_identity_fields(
    client: TestClient, engine
):
    owner = _bootstrap(client)["participant"]
    csrf = _csrf(client)
    project_id = _seed_project(engine)
    _seed_membership(
        engine,
        participant_id=owner["id"],
        scope_kind="project",
        scope_id=project_id,
        role="owner",
    )

    invitation = client.post(
        "/api/v1/invitations",
        json={
            "email": "newcomer@example.com",
            "project_id": project_id,
            "role": "member",
        },
        headers={"X-CSRF-Token": csrf},
    ).json()

    missing_identity = client.post(
        f"/api/v1/invitations/{invitation['id']}/accept",
        json={
            "email": "newcomer@example.com",
            "password": "newcomer long password",
            "token": invitation["token"],
        },
    )
    assert missing_identity.status_code == 422

    accepted = client.post(
        f"/api/v1/invitations/{invitation['id']}/accept",
        json={
            "email": "newcomer@example.com",
            "handle": "newcomer",
            "display_name": "New Comer",
            "password": "newcomer long password",
            "token": invitation["token"],
        },
    )
    assert accepted.status_code == 200, accepted.text
    assert accepted.json()["participant"]["handle"] == "newcomer"


def test_audit_records_actions_without_secrets(client: TestClient, engine):
    _bootstrap(client)
    _login(client, password="definitely wrong", ip="7.7.7.7")
    _login(client, ip="7.7.7.7")

    with engine.connect() as connection:
        rows = connection.execute(
            text("SELECT action, result, details FROM audit_event")
        ).all()

    actions = {(r.action, r.result) for r in rows}
    assert ("auth.bootstrap", "allow") in actions
    assert ("auth.login", "deny") in actions
    assert ("auth.login", "allow") in actions

    raw_details = json.dumps([r.details for r in rows], default=str)
    assert "definitely wrong" not in raw_details
    assert OWNER_PASSWORD not in raw_details
    for row in rows:
        details = row.details or {}
        assert "password" not in details
        assert "token" not in details
        assert "totp_secret" not in details


def test_login_does_not_reveal_account_existence(client: TestClient):
    _bootstrap(client)

    missing_account = _login(
        client, email="nobody@example.com", password="some wrong password", ip="6.6.6.6"
    )
    wrong_password = _login(
        client, email=OWNER_EMAIL, password="some wrong password", ip="6.6.6.6"
    )
    assert missing_account.status_code == wrong_password.status_code == 401
    assert missing_account.json() == wrong_password.json()

    # Both branches perform a real (dummy) Argon2 verification, so their
    # response times stay in the same order of magnitude.
    def _timings(email: str) -> list[float]:
        samples = []
        for _ in range(3):
            started = time.perf_counter()
            _login(client, email=email, password="wrong password", ip="5.5.5.5")
            samples.append(time.perf_counter() - started)
        return samples

    existing = statistics.median(_timings(OWNER_EMAIL))
    missing = statistics.median(_timings("nobody@example.com"))
    assert existing > 0 and missing > 0
    assert max(existing, missing) / min(existing, missing) < 8


def test_session_ttl_boundary_does_not_slide(client, settings, engine, monkeypatch):
    from datetime import timedelta
    from app.api import deps

    _bootstrap(client)
    login = _login(client)
    assert login.status_code == 200
    with engine.connect() as connection:
        created, expires = connection.execute(
            text("SELECT created_at, expires_at FROM session ORDER BY created_at DESC LIMIT 1")
        ).one()
    assert expires - created == timedelta(hours=settings.session_ttl_hours)
    monkeypatch.setattr(deps, "utcnow", lambda: expires - timedelta(microseconds=1))
    assert client.get("/api/v1/auth/me").status_code == 200
    monkeypatch.setattr(deps, "utcnow", lambda: expires)
    assert client.get("/api/v1/auth/me").status_code == 401
    assert client.post("/api/v1/auth/logout", headers={
        "X-CSRF-Token": login.json()["csrf_token"]
    }).status_code == 401


def test_self_service_password_and_session_isolation(client):
    _bootstrap(client)
    root = "/api/v1/auth/"
    owner = {"X-CSRF-Token": _csrf(client)}
    owner_id = client.get(root+"me").json()["session_id"]
    account = {"email": "member@example.test", "password": "fixture-password"}
    assert client.post("/api/v1/participants", headers=owner, json={
        **account, "handle": "member", "display_name": "Member"
    }).status_code == 201
    _login(client, **account)
    first = client.cookies.get("at_session")
    first_id = client.get(root+"me").json()["session_id"]
    other = {"X-CSRF-Token": _login(client, **account).json()["csrf_token"]}
    rows = client.get(root+"sessions").json()["sessions"]
    assert len(rows) == 2 and sum(row["current"] for row in rows) == 1
    assert all(set(row) == {"id", "current", "created_at", "expires_at", "last_seen_at"} for row in rows)
    assert client.delete(root+"sessions/"+owner_id, headers=other).status_code == 404
    assert client.delete(root+"sessions/"+first_id).status_code == 403
    assert client.delete(root+"sessions/"+first_id, headers=other).status_code == 200
    second = client.cookies.get("at_session")
    other = {"X-CSRF-Token": _login(client, **account).json()["csrf_token"]}
    body = {"current_password": account["password"], "new_password": "fixture-replacement"}
    assert client.post(root+"password", json=body).status_code == 403
    invalid = client.post(root+"password", headers=other, json={**body, "new_password": "short"})
    assert invalid.status_code == 422 and "short" not in invalid.text
    wrong = client.post(root+"password", headers=other, json={**body, "current_password": "wrong-value"})
    assert wrong.status_code == 400
    assert len(client.get(root+"sessions").json()["sessions"]) == 2
    assert client.post(root+"password", headers=other, json=body).status_code == 200
    assert len(client.get(root+"sessions").json()["sessions"]) == 1
    for cookie in [first, second]:
        client.cookies.clear()
        client.cookies.set("at_session", cookie)
        assert client.get(root+"me").status_code == 401
    client.cookies.clear()
    assert _login(client, **account).status_code == 401
    assert _login(client, email=account["email"], password=body["new_password"]).status_code == 200


def test_password_change_invalidates_pending_totp_challenge(client):
    _bootstrap(client)
    headers = {"X-CSRF-Token": _csrf(client)}
    root = "/api/v1/auth/"
    setup = client.post(root+"totp/enable", headers=headers).json()
    code = code_for_counter(setup["secret"], current_counter(time.time()))
    assert client.post(root+"totp/verify", json={"code": code}, headers=headers).status_code == 200
    challenge = _login(client).json()["challenge_id"]
    assert client.post(root+"password", headers=headers, json={
        "current_password": OWNER_PASSWORD, "new_password": "fixture-replacement"
    }).status_code == 200
    assert client.post(root+"login/totp", json={
        "challenge_id": challenge, "code": setup["backup_codes"][0]
    }).status_code == 401
    assert _login(client, password="fixture-replacement").json()["totp_required"]
