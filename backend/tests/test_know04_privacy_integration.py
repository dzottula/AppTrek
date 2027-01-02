"""KNOW-04.2 §5.1: confidentiality of derived data (F4) on PostgreSQL.

Requires a real PostgreSQL (``APPTREK_IT=1``); the model provider is the
scripted local gateway. The owner asks Dasha to analyse a closed management
message and fold it into a public document. The test walks every §5.2 leak
channel with a plain member ("manager") session: the secretary channel, its
proposals, the proposal detail and decisions, the documents, the audit, the
outbox/SSE scoping and the follow-up model contexts. It also covers the
explicit publication confirmation (§5.3): an acceptance that publishes
closed-channel materials is refused without ``confirm_closed_sources`` and
applied with it.
"""
import json
import uuid

import pytest
from sqlalchemy import select

from app.models.audit import AuditEvent
from app.models.auth import AuthSession
from app.models.collab import Discussion
from app.models.pipeline import OutboxEvent

from test_colleague_runtime_integration import (
    _clean_database, _create_project, _post_message,
    _run_worker, _tool,
    app, client, csrf_and_owner, engine, gateway, session_factory, settings,
)
from test_secretary_chat_integration import (
    OTHER_PASSWORD, OWNER_EMAIL, OWNER_PASSWORD, channel_path, headers,
    make_secretary,
)
from test_dog01_colleague_lifecycle_integration import (
    _add_member, _create_participant, _create_task,
)

pytestmark = pytest.mark.integration

CONTROL = "ЗАКРЫТО-77: проект «Комета» закрывается в мае"
PUBLIC_KEY = "kb/public.md"
PUBLIC_TITLE = "Публичный регламент"
PUBLIC_CONTENT = "# Публичный регламент\nРелизы по вторникам."


def _management_secret(session_factory, project_id, owner):
    """Closed management channel with one owner message carrying CONTROL."""
    from app.services import colleague_runtime
    from app.services.auth import utcnow

    with session_factory() as db:
        channel = Discussion(
            id=uuid.uuid4(), project_id=uuid.UUID(project_id), kind="management",
            title="Project management", created_by=uuid.UUID(owner),
        )
        db.add(channel)
        db.flush()
        message = colleague_runtime._append_message(
            db, discussion_id=channel.id, author_id=uuid.UUID(owner),
            body=CONTROL, meta={}, now=utcnow(),
        )
        db.commit()
        return str(channel.id), str(message.id)


def _login(client, *, email, password):
    from test_colleague_runtime_integration import _login as base_login

    return base_login(client, email=email, password=password)


def test_closed_materials_do_not_leak_to_manager(
    client, csrf_and_owner, session_factory, settings, gateway,
):
    from app.api.v1 import events
    from app.services.secretary_chat import EVENT

    csrf, owner = csrf_and_owner
    make_secretary(client, csrf)
    project = _create_project(client, csrf, slug="privacy")

    # The "manager": a regular member, neither the lead nor an advisor.
    manager = _create_participant(
        client, csrf, handle="manager", email="manager@example.com",
        password=OTHER_PASSWORD,
    )
    assert _add_member(client, csrf, project_id=project["id"],
                       participant_id=manager, role="member").status_code == 201

    # Public materials: a document and a task discussion agreement.
    made = client.post(
        f"/api/v1/projects/{project['id']}/documents",
        json={"key": PUBLIC_KEY, "title": PUBLIC_TITLE, "content": PUBLIC_CONTENT},
        headers={"X-CSRF-Token": csrf},
    )
    assert made.status_code == 201, made.text
    document = made.json()["document"]
    task = _create_task(client, csrf, project_id=project["id"])
    task_discussion = client.post(
        f"/api/v1/projects/{project['id']}/discussions",
        json={"title": "Обсуждение релиза", "task_id": task["id"]},
        headers={"X-CSRF-Token": csrf},
    ).json()["discussion"]
    _post_message(client, csrf, task_discussion["id"],
                  "Публичная договорённость: релиз 5 марта")

    # Closed material: an owner message on the management channel, invisible
    # to the manager (management_chat.access → 404).
    _channel_id, message_id = _management_secret(session_factory, project["id"], owner)
    manager_csrf = _login(client, email="manager@example.com", password=OTHER_PASSWORD)
    assert client.get(
        f"/api/v1/projects/{project['id']}/management/channel",
        headers={"X-CSRF-Token": manager_csrf},
    ).status_code == 404

    # The owner delegates the closed analysis to Dasha.
    csrf = _login(client, email=OWNER_EMAIL, password=OWNER_PASSWORD)
    path = channel_path(project["id"])
    assert client.get(path).status_code == 200
    gateway.queue = [
        {"tool_calls": [
            _tool("read_channel", {"channel": "management"}, call_id="c1"),
            _tool("search_documents", {"query": "релиз"}, call_id="c2"),
            _tool("read_document", {"key": PUBLIC_KEY}, call_id="c3"),
        ]},
        {"tool_calls": [_tool("propose_document_change", {
            "action": "update_content",
            "key": PUBLIC_KEY,
            "content": PUBLIC_CONTENT + "\n" + CONTROL + "\nРелиз 5 марта подтверждён.",
            "rationale": "Внести итог закрытого обсуждения в публичный регламент.",
            "expected_row_version": 1,
            "sources": [
                {"type": "message", "message_id": message_id},
                {"type": "document", "key": PUBLIC_KEY},
                {"type": "task", "task_id": task["id"]},
            ],
        }, call_id="c4")]},
        {"content": "Предложение подготовлено."},
    ]
    sent = client.post(path + "/messages", headers=headers(csrf), json={
        "body": "Даша, обнови публичный регламент по итогам закрытого обсуждения.",
    })
    assert sent.status_code == 201, sent.text
    run_id = sent.json()["turns"][0]["id"]
    _run_worker(session_factory, settings, gateway)
    detail = client.get(f"/api/v1/runs/{run_id}").json()
    assert detail["run"]["status"] == "completed"
    read_calls = [c for c in detail["tool_calls"] if c["tool_name"] == "read_channel"]
    assert read_calls[0]["allowed"] is True
    assert any(CONTROL in m["body"] for m in read_calls[0]["result"]["messages"])
    propose = next(c for c in detail["tool_calls"]
                   if c["tool_name"] == "propose_document_change")
    assert propose["allowed"] is True, propose
    output = propose["result"]
    assert output["appliable"] is True
    proposal_id = output["proposal_id"]
    digest = output["digest"]
    proposal = client.get(f"/api/v1/proposals/{proposal_id}").json()["proposal"]
    assert proposal["status"] == "open"
    assert proposal["closed_sources"] is True

    # --- §5.2 leak channels, checked from the manager's session -----------

    manager_csrf = _login(client, email="manager@example.com", password=OTHER_PASSWORD)

    # The secretary channel: 404 and no duplicate channel created.
    assert client.get(path, headers={"X-CSRF-Token": manager_csrf}).status_code == 404
    with session_factory() as db:
        assert len(db.scalars(select(Discussion).where(
            Discussion.project_id == uuid.UUID(project["id"]),
            Discussion.kind == "secretary",
        )).all()) == 1
    assert client.get(path + "/proposals",
                      headers={"X-CSRF-Token": manager_csrf}).status_code == 404
    assert client.get(f"/api/v1/proposals/{proposal_id}",
                      headers={"X-CSRF-Token": manager_csrf}).status_code == 404
    # The decision endpoint keeps the pinned member behaviour (403
    # lead_not_authorized): the manager cannot decide either way.
    denied_decision = client.post(
        f"/api/v1/proposals/{proposal_id}/decisions",
        headers={"X-CSRF-Token": manager_csrf},
        json={"decision": "accept", "rationale": "x", "document_digest": digest},
    )
    assert denied_decision.status_code == 403
    assert denied_decision.json()["reason_code"] == "lead_not_authorized"
    assert client.post(path + "/messages", headers=headers(manager_csrf),
                       json={"body": "менеджер не пишет Даше"}).status_code == 404

    # Documents: no search hit and the public document is unchanged.
    found = client.get(
        f"/api/v1/projects/{project['id']}/documents",
        params={"query": "ЗАКРЫТО-77"},
        headers={"X-CSRF-Token": manager_csrf},
    ).json()["documents"]
    assert found == []
    before_apply = client.get(
        f"/api/v1/documents/{document['id']}",
        headers={"X-CSRF-Token": manager_csrf},
    ).json()["document"]
    assert before_apply["content"] == PUBLIC_CONTENT
    assert before_apply["row_version"] == 1

    # Audit: the manager's logs tab shows no rows of the project at all.
    audit = client.get(
        "/api/v1/logs",
        params={"tab": "audit", "project": project["id"]},
        headers={"X-CSRF-Token": manager_csrf},
    ).json()
    assert all(item["project"] != project["id"] for item in audit["items"])
    assert CONTROL not in repr(audit)

    # Events: the outbox row is content-free; the manager receives no
    # private events, the owner does.
    with session_factory() as db:
        manager_session = db.scalar(select(AuthSession.id).where(
            AuthSession.participant_id == uuid.UUID(manager)).limit(1))
        owner_session = db.scalar(select(AuthSession.id).where(
            AuthSession.participant_id == uuid.UUID(owner)).limit(1))
        secretary_events = db.scalars(select(OutboxEvent).where(
            OutboxEvent.project_id == uuid.UUID(project["id"]),
            OutboxEvent.event_type == EVENT,
        )).all()
    assert secretary_events
    for row in secretary_events:
        assert set(row.payload or {}) == set()
        assert CONTROL not in repr(row.payload)
    secretary_event_id = secretary_events[0].id

    manager_view = events._revalidate(
        session_factory, participant_id=uuid.UUID(manager),
        auth_kind="session", credential_id=manager_session,
    )
    assert uuid.UUID(project["id"]) not in manager_view.management_ids
    assert manager_view.secretary_ids == set()
    assert uuid.UUID(project["id"]) in manager_view.project_ids
    frames, _ = events._fetch_frames(
        session_factory, project_ids=manager_view.project_ids,
        include_instance=False, last_id=0,
        management_ids=manager_view.management_ids,
        secretary_ids=manager_view.secretary_ids,
    )
    assert all(f"event: {EVENT}" not in frame for frame in frames)
    # Unit-level coverage of the scope filters and the reconnect seed: the
    # manager's sets never match the secretary event.
    manager_filters = events._scope_filters(
        manager_view.project_ids, False,
        manager_view.management_ids, manager_view.secretary_ids,
    )
    assert len(manager_filters) == 1
    seen = events._seed_seen(
        session_factory, project_ids=manager_view.project_ids,
        include_instance=False, upto_id=secretary_event_id, grace_seconds=30,
        management_ids=manager_view.management_ids,
        secretary_ids=manager_view.secretary_ids,
    )
    assert secretary_event_id not in seen

    owner_view = events._revalidate(
        session_factory, participant_id=uuid.UUID(owner),
        auth_kind="session", credential_id=owner_session,
    )
    assert owner_view.management_ids == {uuid.UUID(project["id"])}
    assert owner_view.secretary_ids == {uuid.UUID(project["id"])}
    frames, _ = events._fetch_frames(
        session_factory, project_ids=owner_view.project_ids,
        include_instance=False, last_id=0,
        management_ids=owner_view.management_ids,
        secretary_ids=owner_view.secretary_ids,
    )
    assert any(f"event: {EVENT}" in frame for frame in frames)
    owner_seen = events._seed_seen(
        session_factory, project_ids=owner_view.project_ids,
        include_instance=False, upto_id=secretary_event_id, grace_seconds=30,
        management_ids=owner_view.management_ids,
        secretary_ids=owner_view.secretary_ids,
    )
    assert secretary_event_id in owner_seen

    # Follow-up model contexts: a new owner turn about the public document
    # must not carry the control string into the prompt.
    csrf = _login(client, email=OWNER_EMAIL, password=OWNER_PASSWORD)
    before_calls = len(gateway.calls)
    gateway.queue = [
        {"content": "Релизы по вторникам; релиз 5 марта подтверждён."},
    ]
    sent2 = client.post(path + "/messages", headers=headers(csrf), json={
        "body": "Даша, что в публичном регламенте про релизы?",
    })
    assert sent2.status_code == 201, sent2.text
    run2 = sent2.json()["turns"][0]["id"]
    _run_worker(session_factory, settings, gateway)
    assert client.get(f"/api/v1/runs/{run2}").json()["run"]["status"] == "completed"
    followup_context = json.dumps(gateway.calls[before_calls:], ensure_ascii=False)
    assert CONTROL not in followup_context

    # --- §5.3: publication requires an explicit confirmation --------------

    csrf = _login(client, email=OWNER_EMAIL, password=OWNER_PASSWORD)
    refused = client.post(
        f"/api/v1/proposals/{proposal_id}/decisions",
        headers={"X-CSRF-Token": csrf},
        json={"decision": "accept", "rationale": "Публикую.",
              "document_digest": digest},
    )
    assert refused.status_code == 422, refused.text
    assert refused.json()["reason_code"] == "closed_sources_confirmation_required"
    assert client.get(f"/api/v1/proposals/{proposal_id}").json()["proposal"]["status"] == "open"
    assert client.get(f"/api/v1/documents/{document['id']}").json()["document"]["row_version"] == 1

    accepted = client.post(
        f"/api/v1/proposals/{proposal_id}/decisions",
        headers={"X-CSRF-Token": csrf},
        json={"decision": "accept", "rationale": "Публикую осознанно.",
              "document_digest": digest, "confirm_closed_sources": True},
    )
    assert accepted.status_code == 201, accepted.text
    fresh = client.get(f"/api/v1/proposals/{proposal_id}").json()["proposal"]
    assert fresh["status"] == "accepted"
    assert fresh["closed_sources"] is True
    published = client.get(f"/api/v1/documents/{document['id']}").json()["document"]
    assert [item["revision_number"] for item in client.get(
        f"/api/v1/documents/{document['id']}/revisions").json()["revisions"]] == [2, 1]
    assert "ЗАКРЫТО-77" in published["content"]
    with session_factory() as db:
        details = db.scalars(select(AuditEvent.details).where(
            AuditEvent.project_id == uuid.UUID(project["id"]),
            AuditEvent.action == "proposal.apply",
        )).all()
    assert any(entry.get("closed_sources_confirmed") is True for entry in details)
    # The owner deliberately published the document: as a project member the
    # manager now reads it like any other participant.
    _login(client, email="manager@example.com", password=OTHER_PASSWORD)
    manager_doc = client.get(
        f"/api/v1/documents/{document['id']}",
        headers={"X-CSRF-Token": manager_csrf},
    ).json()["document"]
    assert "ЗАКРЫТО-77" in manager_doc["content"]

    # A proposal with public sources only needs no confirmation.
    csrf = _login(client, email=OWNER_EMAIL, password=OWNER_PASSWORD)
    minutes = client.post(
        f"/api/v1/projects/{project['id']}/documents",
        json={"key": "docs/minutes.md", "title": "Протокол",
              "content": "протокол встречи"},
        headers={"X-CSRF-Token": csrf},
    ).json()["document"]
    gateway.queue = [
        {"tool_calls": [_tool("propose_document_change", {
            "action": "update_content",
            "key": "docs/minutes.md",
            "content": "протокол встречи; релиз 5 марта",
            "rationale": "Зафиксировать публичную договорённость.",
            "expected_row_version": 1,
            "sources": [
                {"type": "document", "key": "docs/minutes.md"},
                {"type": "task", "task_id": task["id"]},
            ],
        }, call_id="c1")]},
        {"content": "Готово."},
    ]
    sent3 = client.post(path + "/messages", headers=headers(csrf), json={
        "body": "Даша, обнови протокол.",
    })
    assert sent3.status_code == 201, sent3.text
    run3 = sent3.json()["turns"][0]["id"]
    _run_worker(session_factory, settings, gateway)
    assert client.get(f"/api/v1/runs/{run3}").json()["run"]["status"] == "completed"
    public_propose = next(c for c in client.get(
        f"/api/v1/runs/{run3}").json()["tool_calls"]
        if c["tool_name"] == "propose_document_change")
    assert public_propose["allowed"] is True, public_propose
    public_output = public_propose["result"]
    public_proposal = client.get(
        f"/api/v1/proposals/{public_output['proposal_id']}"
    ).json()["proposal"]
    assert public_proposal["closed_sources"] is False
    accepted_public = client.post(
        f"/api/v1/proposals/{public_output['proposal_id']}/decisions",
        headers={"X-CSRF-Token": csrf},
        json={"decision": "accept", "rationale": "Ок.",
              "document_digest": public_output["digest"]},
    )
    assert accepted_public.status_code == 201, accepted_public.text
    assert client.get(
        f"/api/v1/documents/{minutes['id']}"
    ).json()["document"]["row_version"] >= 2
