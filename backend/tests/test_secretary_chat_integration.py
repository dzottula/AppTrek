"""KNOW-04 stage 1: the project knowledge assistant channel (Dasha) on PostgreSQL.

Requires a real PostgreSQL (``APPTREK_IT=1``); the model provider is the
scripted local gateway, so no network is used. Covers the channel lifecycle,
the owner-only scheduling, the secretary availability guard, the access
matrix, CSRF, project isolation, DB constraints, the migration on a clean
database and the SSE event filtering.
"""
import os
import time
import uuid

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, func, inspect, select, text
from sqlalchemy.exc import IntegrityError

from app.models.pipeline import OutboxEvent

from test_colleague_runtime_integration import (
    OWNER_EMAIL, OWNER_PASSWORD, _clean_database, _create_colleague,
    _create_config, _create_provider, _create_project, _login, _run_worker,
    app, client, csrf_and_owner, engine, gateway, session_factory, settings,
)
from test_dog01_colleague_lifecycle_integration import (
    _add_member, _create_participant, _create_task,
)

pytestmark = pytest.mark.integration

BACKEND_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OTHER_PASSWORD = "another long password"


def headers(csrf):
    return {"X-CSRF-Token": csrf, "Idempotency-Key": str(uuid.uuid4())}


def channel_path(project_id):
    return "/api/v1/projects/" + project_id + "/secretary/channel"


def make_secretary(client, csrf, handle="dasha"):
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])
    colleague = _create_colleague(client, csrf, config["id"], handle=handle)
    response = client.put("/api/v1/roles/secretary", headers=headers(csrf),
                          json={"previous": None, "candidate": colleague["id"], "version": 0})
    assert response.status_code == 200, response.text
    return response.json()["colleague"]


def seat_version(engine):
    with engine.connect() as conn:
        return conn.scalar(text(
            "select seat_version from colleague where is_system_secretary"))


def test_owner_opens_one_permanent_channel(client, csrf_and_owner, engine):
    csrf, owner = csrf_and_owner
    project = _create_project(client, csrf)
    path = channel_path(project["id"])

    first = client.get(path)
    assert first.status_code == 200, first.text
    body = first.json()
    assert body["kind"] == "secretary" and body["title"] == "Project knowledge assistant"
    assert body["active"] is True and body["owner"] is True
    assert body["messages"] == [] and body["turns"] == []
    assert body["participants"]["secretary"]["participant_id"] is None
    assert body["participants"]["secretary"]["reason"] == "secretary_missing"
    assert body["participants"]["owner"]["participant_id"] == owner
    assert body["participants"]["owner"]["available"] is True
    with engine.connect() as conn:
        rows = conn.execute(text(
            "select id, kind, task_id, project_id from discussion where project_id = :p"),
            {"p": project["id"]}).all()
    assert len(rows) == 1 and rows[0][1] == "secretary" and rows[0][2] is None

    second = client.get(path)
    assert second.status_code == 200 and second.json()["id"] == body["id"]
    with engine.connect() as conn:
        count = conn.scalar(text(
            "select count(*) from discussion where project_id = :p and kind = 'secretary'"),
            {"p": project["id"]})
    assert count == 1


def test_owner_message_runs_secretary_turn(client, csrf_and_owner, session_factory,
                                           settings, gateway, engine):
    csrf, owner = csrf_and_owner
    secretary = make_secretary(client, csrf)
    project = _create_project(client, csrf)
    path = channel_path(project["id"])

    view = client.get(path).json()
    assert view["participants"]["secretary"]["participant_id"] == secretary["participant_id"]
    assert view["participants"]["secretary"]["available"] is True

    sent = client.post(path + "/messages", headers=headers(csrf),
                       json={"body": "Dasha, what did we agree on?", "client_message_id": "cmid-1"})
    assert sent.status_code == 201, sent.text
    assert sent.json()["message"]["body"] == "Dasha, what did we agree on?"
    assert sent.json()["message"]["meta"]["client_message_id"] == "cmid-1"
    turn = sent.json()["turns"][0]
    assert turn["target"] == "secretary" and turn["status"] == "queued"
    assert turn["generation"]

    thread_id = sent.json()["message"]["discussion_id"]
    with engine.connect() as conn:
        status, version = conn.execute(text(
            "select status, secretary_version from colleague_run "
            "where discussion_id = :d order by created_at desc limit 1"),
            {"d": thread_id}).one()
    assert status in ("queued", "running")
    assert version == seat_version(engine)

    gateway.queue = [{"content": "We agreed to keep one channel per project."}]
    _run_worker(session_factory, settings, gateway)
    view = client.get(path).json()
    assert [item["body"] for item in view["messages"]] == [
        "Dasha, what did we agree on?", "We agreed to keep one channel per project."]
    assert view["messages"][-1]["author_participant_id"] == secretary["participant_id"]
    assert view["turns"][-1]["status"] == "completed"
    assert view["turns"][-1]["reason"] is None
    # KNOW-04.2 F3: every call is journalled against the run via
    # chat_run_id, so the channel reports the per-turn usage aggregate.
    usage = view["turns"][-1]["usage"]
    assert usage["calls"] == 1 and usage["status"] == "ok"
    assert usage["prompt_tokens"] == 10 and usage["completion_tokens"] == 5
    assert usage["cost_amount"] == "0.000000" and usage["currency"] == "USD"
    assert usage["cost_unknown"] is False and usage["error_code"] is None
    assert isinstance(usage["latency_ms"], int)
    assert view["turns"][-1]["stop_requested"] is False
    assert view["turns"][-1]["can_resume"] is False
    with engine.connect() as conn:
        status = conn.scalar(text(
            "select status from colleague_run where discussion_id = :d"), {"d": thread_id})
    assert status == "completed"


def test_second_message_while_turn_active_is_409(client, csrf_and_owner, engine):
    csrf, owner = csrf_and_owner
    make_secretary(client, csrf)
    project = _create_project(client, csrf)
    path = channel_path(project["id"])
    assert client.get(path).status_code == 200

    first = client.post(path + "/messages", headers=headers(csrf),
                        json={"body": "First request."})
    assert first.status_code == 201, first.text
    duplicate = client.post(path + "/messages", headers=headers(csrf),
                            json={"body": "Second request while the turn is queued."})
    assert duplicate.status_code == 409
    assert duplicate.json()["reason_code"] == "turn_in_progress"
    view = client.get(path).json()
    assert [item["body"] for item in view["messages"]] == ["First request."]
    with engine.connect() as conn:
        count = conn.scalar(text(
            "select count(*) from colleague_run where project_id = :p"), {"p": project["id"]})
    assert count == 1


def test_channel_is_not_blocked_by_active_turn(client, csrf_and_owner, engine):
    """KNOW-04 stage 4: the worker's project-row lock must not freeze the channel.

    While a turn runs, the worker transaction holds a KEY SHARE lock on the
    project row (from inserts referencing it) until the model call ends; the
    second connection below reproduces that with ``FOR SHARE``. Reading the
    channel and the 409 fast path must not wait for that lock: both calls are
    measured and must finish well under 5 seconds (before the fix they hung
    on ``FOR UPDATE`` for as long as the holder kept the row). The holder
    session also arms ``idle_in_transaction_session_timeout`` so a regression
    fails on the elapsed-time assertion instead of hanging the test forever.
    """
    csrf, owner = csrf_and_owner
    make_secretary(client, csrf)
    project = _create_project(client, csrf)
    path = channel_path(project["id"])
    assert client.get(path).status_code == 200

    first = client.post(path + "/messages", headers=headers(csrf),
                        json={"body": "The long turn starts."})
    assert first.status_code == 201, first.text
    with engine.begin() as conn:
        conn.execute(text(
            "update colleague_run set status = 'running' where project_id = :p"),
            {"p": project["id"]})

    holder = engine.connect()
    holder.execute(text("SET idle_in_transaction_session_timeout = '10s'"))
    holder.execute(text(
        "SELECT stopped FROM project WHERE id = :i FOR SHARE"), {"i": project["id"]})
    try:
        started = time.monotonic()
        view = client.get(path)
        read_elapsed = time.monotonic() - started
        assert view.status_code == 200, view.text
        assert view.json()["turns"][-1]["status"] == "running"
        assert read_elapsed < 5, (
            f"channel read blocked {read_elapsed:.1f}s by the active turn")

        started = time.monotonic()
        denied = client.post(path + "/messages", headers=headers(csrf),
                             json={"body": "While the turn is still running."})
        send_elapsed = time.monotonic() - started
        assert denied.status_code == 409, denied.text
        assert denied.json()["reason_code"] == "turn_in_progress"
        assert send_elapsed < 5, (
            f"send blocked {send_elapsed:.1f}s by the active turn")
        with engine.connect() as conn:
            count = conn.scalar(text(
                "select count(*) from message where discussion_id = :d"),
                {"d": first.json()["message"]["discussion_id"]})
        assert count == 1
    finally:
        holder.invalidate()

    # With the worker transaction gone, the normal flow keeps working.
    with engine.begin() as conn:
        conn.execute(text(
            "update colleague_run set status = 'completed' where project_id = :p"),
            {"p": project["id"]})
    again = client.post(path + "/messages", headers=headers(csrf),
                        json={"body": "After the turn ended."})
    assert again.status_code == 201, again.text


def test_secretary_unavailable_leaves_no_side_effects(client, csrf_and_owner, engine):
    csrf, owner = csrf_and_owner
    project = _create_project(client, csrf)
    path = channel_path(project["id"])

    missing = client.post(path + "/messages", headers=headers(csrf),
                          json={"body": "Nobody is home."})
    assert missing.status_code == 409
    assert missing.json()["reason_code"] == "secretary_unavailable"
    with engine.connect() as conn:
        assert conn.scalar(text(
            "select count(*) from colleague_run where project_id = :p"), {"p": project["id"]}) == 0
        assert conn.scalar(text(
            "select count(*) from discussion where project_id = :p"), {"p": project["id"]}) == 0

    make_secretary(client, csrf)
    with engine.begin() as conn:
        conn.execute(text("update colleague set status = 'disabled' where is_system_secretary"))
    disabled = client.post(path + "/messages", headers=headers(csrf),
                           json={"body": "Disabled secretary."})
    assert disabled.status_code == 409
    assert disabled.json()["reason_code"] == "secretary_unavailable"
    view = client.get(path).json()
    assert view["participants"]["secretary"]["available"] is False
    assert view["participants"]["secretary"]["reason"] == "colleague_disabled"
    assert view["messages"] == []
    with engine.connect() as conn:
        assert conn.scalar(text(
            "select count(*) from colleague_run where project_id = :p"), {"p": project["id"]}) == 0


def _project_with_people(client, csrf, owner, *, slug):
    """Project with a human lead, a regular member, a viewer and an outsider."""
    project = _create_project(client, csrf, slug=slug)
    people = {}
    for role, handle, email in (
        ("lead", "humanlead", "lead@example.com"),
        ("member", "plainmember", "plain@example.com"),
        ("viewer", "quietviewer", "watcher@example.com"),
        ("outsider", "outsider", "outsider@example.com"),
    ):
        people[role] = _create_participant(client, csrf, handle=handle, email=email,
                                           password=OTHER_PASSWORD)
    for role, role_name in (("lead", "member"), ("member", "member"), ("viewer", "viewer")):
        assert _add_member(client, csrf, project_id=project["id"],
                           participant_id=people[role], role=role_name).status_code == 201
    result = client.put("/api/v1/projects/" + project["id"] + "/lead", headers=headers(csrf),
                        json={"previous": owner, "candidate": people["lead"], "version": 1})
    assert result.status_code == 200, result.text
    return project, people


def test_access_matrix(client, csrf_and_owner):
    csrf, owner = csrf_and_owner
    project, people = _project_with_people(client, csrf, owner, slug="access")
    path = channel_path(project["id"])

    owner_view = client.get(path)
    assert owner_view.status_code == 200
    assert owner_view.json()["participants"]["lead"]["participant_id"] == people["lead"]

    def login_as(email):
        return _login(client, email=email, password=OTHER_PASSWORD)

    # KNOW-04.2 §5.3: the channel is owner-only, the lead gets 404 too.
    lead_csrf = login_as("lead@example.com")
    assert client.get(path).status_code == 404
    denied = client.post(path + "/messages", headers=headers(lead_csrf),
                         json={"body": "The lead cannot even read Dasha."})
    assert denied.status_code == 404
    assert denied.json()["reason_code"] == "not_found"

    login_as("plain@example.com")
    assert client.get(path).status_code == 404
    assert client.post(path + "/messages", headers=headers(login_as("plain@example.com")),
                       json={"body": "hidden from members"}).status_code == 404

    login_as("watcher@example.com")
    assert client.get(path).status_code == 404

    login_as("outsider@example.com")
    assert client.get(path).status_code == 404
    assert client.post(path + "/messages", headers=headers(login_as("outsider@example.com")),
                       json={"body": "not a member"}).status_code == 404

    owner_csrf = _login(client, email=OWNER_EMAIL, password=OWNER_PASSWORD)
    token = client.post("/api/v1/tokens", headers=headers(owner_csrf),
                        json={"name": "know04", "scopes": ["discussions:write"]})
    assert token.status_code == 201, token.text
    bearer = {"Authorization": "Bearer " + token.json()["token"],
              "Idempotency-Key": str(uuid.uuid4())}
    refused = client.get(path, headers={"Authorization": bearer["Authorization"]})
    assert refused.status_code == 403
    assert refused.json()["reason_code"] == "session_required"
    write = client.post(path + "/messages", headers=bearer, json={"body": "token write"})
    assert write.status_code == 403
    assert write.json()["reason_code"] == "session_required"


def test_post_requires_csrf(client, csrf_and_owner):
    csrf, owner = csrf_and_owner
    project = _create_project(client, csrf)
    path = channel_path(project["id"])
    bare = client.post(path + "/messages", headers={"Idempotency-Key": str(uuid.uuid4())},
                       json={"body": "no csrf"})
    assert bare.status_code == 403


def test_projects_are_isolated(client, csrf_and_owner, session_factory, settings, gateway, engine):
    csrf, owner = csrf_and_owner
    make_secretary(client, csrf)
    alpha = _create_project(client, csrf, slug="alpha")
    beta = _create_project(client, csrf, slug="beta")
    alpha_path, beta_path = channel_path(alpha["id"]), channel_path(beta["id"])

    assert client.get(beta_path).status_code == 200
    sent = client.post(alpha_path + "/messages", headers=headers(csrf),
                       json={"body": "Alpha-only knowledge question."})
    assert sent.status_code == 201, sent.text
    gateway.queue = [{"content": "Alpha-only answer."}]
    _run_worker(session_factory, settings, gateway)

    alpha_view = client.get(alpha_path).json()
    beta_view = client.get(beta_path).json()
    assert [item["body"] for item in alpha_view["messages"]] == [
        "Alpha-only knowledge question.", "Alpha-only answer."]
    assert beta_view["messages"] == []
    assert beta_view["turns"] == []
    with engine.connect() as conn:
        alpha_runs = conn.scalar(text(
            "select count(*) from colleague_run where project_id = :p"), {"p": alpha["id"]})
        beta_runs = conn.scalar(text(
            "select count(*) from colleague_run where project_id = :p"), {"p": beta["id"]})
    assert alpha_runs == 1 and beta_runs == 0


def test_discussion_constraints(client, csrf_and_owner, engine):
    csrf, owner = csrf_and_owner
    project = _create_project(client, csrf)
    task = _create_task(client, csrf, project_id=project["id"])
    assert client.get(channel_path(project["id"])).status_code == 200

    with pytest.raises(IntegrityError) as check_exc:
        with engine.begin() as conn:
            conn.execute(text(
                "insert into discussion (id, project_id, task_id, kind, title, created_by) "
                "values (gen_random_uuid(), :p, :t, 'secretary', 'bad', :o)"),
                {"p": project["id"], "t": task["id"], "o": owner})
    assert "ck_discussion_kind" in str(check_exc.value.orig)

    with pytest.raises(IntegrityError) as unique_exc:
        with engine.begin() as conn:
            conn.execute(text(
                "insert into discussion (id, project_id, kind, title, created_by) "
                "values (gen_random_uuid(), :p, 'secretary', 'dupe', :o)"),
                {"p": project["id"], "o": owner})
    assert "uq_discussion_secretary_project" in str(unique_exc.value.orig)


def test_migration_on_clean_database(postgres_url):
    """Upgrade head twice on a fresh database; downgrade guards its data."""
    clean_name = "apptrek_know04_clean"
    base_url = postgres_url.rsplit("/", 1)[0]
    clean_url = f"{base_url}/{clean_name}"
    admin = create_engine(f"{base_url}/postgres", isolation_level="AUTOCOMMIT")
    config = Config(os.path.join(BACKEND_DIR, "alembic.ini"))
    previous_url = os.environ.get("DATABASE_URL")
    os.environ["DATABASE_URL"] = clean_url
    try:
        with admin.connect() as conn:
            conn.execute(text(f'DROP DATABASE IF EXISTS {clean_name}'))
            conn.execute(text(f'CREATE DATABASE {clean_name}'))
        try:
            command.upgrade(config, "head")
            command.upgrade(config, "head")

            clean = create_engine(clean_url)
            with clean.begin() as conn:
                owner_id = conn.execute(text(
                    "insert into participant (id, kind, handle, display_name) "
                    "values (gen_random_uuid(), 'human', 'clean-owner', 'Clean owner') "
                    "returning id")).scalar_one()
                project_id = conn.execute(text(
                    "insert into project (id, slug, name, owner_participant_id) "
                    "values (gen_random_uuid(), 'clean-migration', 'Clean', :o) returning id"),
                    {"o": owner_id}).scalar_one()
                conn.execute(text(
                    "insert into discussion (id, project_id, kind, title, created_by) "
                    "values (gen_random_uuid(), :p, 'secretary', 'Clean channel', :o)"),
                    {"p": project_id, "o": owner_id})
            clean.dispose()

            with pytest.raises(RuntimeError, match="secretary"):
                # KNOW-04 stage 2 moved the head to 0053; step over it first
                # (no v2 data on the clean database), then hit the 0052 guard.
                command.downgrade(config, "0052_know04_secretary_channel")
                command.downgrade(config, "-1")

            clean = create_engine(clean_url)
            with clean.begin() as conn:
                conn.execute(text("delete from discussion where kind = 'secretary'"))
            clean.dispose()

            command.downgrade(config, "-1")
            clean = create_engine(clean_url)
            index_names = {index["name"] for index in inspect(clean).get_indexes("discussion")}
            clean.dispose()
            assert "uq_discussion_secretary_project" not in index_names

            command.upgrade(config, "head")
            clean = create_engine(clean_url)
            index_names = {index["name"] for index in inspect(clean).get_indexes("discussion")}
            constraint_names = {check["name"]
                                for check in inspect(clean).get_check_constraints("discussion")}
            clean.dispose()
            assert "uq_discussion_secretary_project" in index_names
            assert "ck_discussion_kind" in constraint_names
        finally:
            with admin.connect() as conn:
                conn.execute(text(f'DROP DATABASE IF EXISTS {clean_name}'))
    finally:
        if previous_url is None:
            os.environ.pop("DATABASE_URL", None)
        else:
            os.environ["DATABASE_URL"] = previous_url
        admin.dispose()


def test_secretary_events_reach_owner_only(client, csrf_and_owner, session_factory):
    """KNOW-04.2 §5.3: ``secretary.channel_changed`` is delivered to project
    owners only; management events keep reaching owner and lead."""
    from app.api.v1 import events
    from app.models.auth import AuthSession
    from app.services.management_chat import PRIVATE_EVENT
    from app.services.secretary_chat import EVENT

    csrf, owner = csrf_and_owner
    project, people = _project_with_people(client, csrf, owner, slug="events")
    path = channel_path(project["id"])
    member_id = uuid.UUID(people["member"])
    lead_id = uuid.UUID(people["lead"])

    # Sessions exist only after a login; log in as each reader, then return
    # to the owner for the write below.
    _login(client, email="plain@example.com", password=OTHER_PASSWORD)
    _login(client, email="lead@example.com", password=OTHER_PASSWORD)
    csrf = _login(client, email=OWNER_EMAIL, password=OWNER_PASSWORD)
    with session_factory() as db:
        member_session = db.scalar(select(AuthSession.id).where(
            AuthSession.participant_id == member_id).limit(1))
        lead_session = db.scalar(select(AuthSession.id).where(
            AuthSession.participant_id == lead_id).limit(1))
        cursor = db.scalar(select(func.max(OutboxEvent.id))) or 0
    member_view = events._revalidate(session_factory, participant_id=member_id,
                                     auth_kind="session", credential_id=member_session)
    assert member_view.management_ids == set()
    assert member_view.secretary_ids == set()
    assert uuid.UUID(project["id"]) in member_view.project_ids

    make_secretary(client, csrf)
    sent = client.post(path + "/messages", headers=headers(csrf),
                       json={"body": "Trigger the secretary event."})
    assert sent.status_code == 201, sent.text
    # A management note triggers the other private event class for the lead.
    mgmt_path = f"/api/v1/projects/{project['id']}/management/channel"
    lead_version = client.get(mgmt_path).json()["lead_version"]
    note = client.post(mgmt_path + "/messages", headers=headers(csrf), json={
        "body": "Trigger the management event.", "intent": "note",
        "lead_version": lead_version,
    })
    assert note.status_code == 201, note.text

    # A plain member receives neither the secretary nor the management event.
    frames, _ = events._fetch_frames(session_factory, project_ids=member_view.project_ids,
                                     include_instance=False, last_id=cursor,
                                     management_ids=member_view.management_ids,
                                     secretary_ids=member_view.secretary_ids)
    assert all(f"event: {EVENT}" not in frame for frame in frames)
    assert all(f"event: {PRIVATE_EVENT}" not in frame for frame in frames)

    owner_id = uuid.UUID(owner)
    with session_factory() as db:
        owner_session = db.scalar(select(AuthSession.id).where(
            AuthSession.participant_id == owner_id).limit(1))
    owner_view = events._revalidate(session_factory, participant_id=owner_id,
                                    auth_kind="session", credential_id=owner_session)
    assert owner_view.management_ids == {uuid.UUID(project["id"])}
    assert owner_view.secretary_ids == {uuid.UUID(project["id"])}
    frames, _ = events._fetch_frames(session_factory, project_ids=owner_view.project_ids,
                                     include_instance=False, last_id=cursor,
                                     management_ids=owner_view.management_ids,
                                     secretary_ids=owner_view.secretary_ids)
    assert any(f"event: {EVENT}" in frame for frame in frames)

    # The lead keeps the management channel but must not see Dasha's events.
    lead_view = events._revalidate(session_factory, participant_id=lead_id,
                                   auth_kind="session", credential_id=lead_session)
    assert lead_view.management_ids == {uuid.UUID(project["id"])}
    assert lead_view.secretary_ids == set()
    frames, _ = events._fetch_frames(session_factory, project_ids=lead_view.project_ids,
                                     include_instance=False, last_id=cursor,
                                     management_ids=lead_view.management_ids,
                                     secretary_ids=lead_view.secretary_ids)
    assert any(f"event: {PRIVATE_EVENT}" in frame for frame in frames)
    assert all(f"event: {EVENT}" not in frame for frame in frames)
    # And without the secretary set the management-only delivery cannot
    # smuggle the secretary event in either.
    frames, _ = events._fetch_frames(session_factory, project_ids=lead_view.project_ids,
                                     include_instance=False, last_id=cursor,
                                     management_ids=lead_view.management_ids)
    assert all(f"event: {EVENT}" not in frame for frame in frames)
