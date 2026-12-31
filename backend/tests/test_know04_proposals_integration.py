"""KNOW-04 stage 2: proposal agreement, application and defer/reopen on PostgreSQL.

Requires a real PostgreSQL (``APPTREK_IT=1``); the model provider is the
scripted local gateway. Covers the single trusted apply point (ADR-051),
digest verification, conflicts, idempotency, git-import read-only proposals
and the ``deferred`` lifecycle (KNOW-04.1 В3/В4).
"""
import uuid

import pytest
from sqlalchemy import text

from test_colleague_runtime_integration import (
    OWNER_EMAIL, OWNER_PASSWORD,
    _clean_database, _create_project, _run_worker, _tool,
    app, client, csrf_and_owner, engine, gateway, session_factory, settings,
)
from test_dog01_colleague_lifecycle_integration import (
    _add_member, _create_participant,
)
from test_secretary_chat_integration import (
    OTHER_PASSWORD, _project_with_people, channel_path, headers, make_secretary,
)

pytestmark = pytest.mark.integration


def _upload(client, csrf, project_id, key, title, content):
    response = client.post(
        f"/api/v1/projects/{project_id}/documents",
        json={"key": key, "title": title, "content": content},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["document"]


def _make_proposal(client, csrf, session_factory, settings, gateway, project_id, tool_args, body="Dasha, подготовь изменение."):
    path = channel_path(project_id)
    assert client.get(path).status_code == 200
    gateway.queue = [
        {"tool_calls": [_tool("propose_document_change", tool_args, call_id="c1")]},
        {"content": "Предложение готово."},
    ]
    sent = client.post(path + "/messages", headers=headers(csrf), json={"body": body})
    assert sent.status_code == 201, sent.text
    run_id = sent.json()["turns"][0]["id"]
    _run_worker(session_factory, settings, gateway)
    detail = client.get(f"/api/v1/runs/{run_id}").json()
    call = detail["tool_calls"][0]
    assert call["allowed"] is True, call
    return call["result"]


def _decide(client, csrf, proposal_id, decision, digest, rationale="Приемлемо."):
    return client.post(
        f"/api/v1/proposals/{proposal_id}/decisions",
        headers={"X-CSRF-Token": csrf},
        json={
            "decision": decision,
            "rationale": rationale,
            "document_digest": digest,
        },
    )


def _revisions(client, document_id):
    return client.get(f"/api/v1/documents/{document_id}/revisions").json()["revisions"]


def test_apply_create_document_is_atomic_and_idempotent(
    client, csrf_and_owner, session_factory, settings, gateway
):
    csrf, _ = csrf_and_owner
    make_secretary(client, csrf)
    project = _create_project(client, csrf)
    target = _upload(client, csrf, project["id"], "docs/base.md", "Base", "base")

    output = _make_proposal(client, csrf, session_factory, settings, gateway, project["id"], {
        "action": "create_document",
        "key": "docs/created.md",
        "title": "Созданный документ",
        "content": "# Созданный\nТекст предложения.",
        "metadata": {"category": "reference", "summary": "Итог анализа", "tags": ["know04"]},
        "links": ["docs/base.md"],
        "rationale": "Матрица решений разбросана по обсуждениям.",
        "sources": [{"type": "document", "key": "docs/base.md"}],
    })
    assert output["appliable"] is True
    proposal_id = output["proposal_id"]

    created = _decide(client, csrf, proposal_id, "accept", output["digest"])
    assert created.status_code == 201, created.text
    proposal = client.get(f"/api/v1/proposals/{proposal_id}").json()["proposal"]
    assert proposal["status"] == "accepted"
    assert proposal["target_document"] is None
    assert proposal["base_revision"] is None
    assert proposal["content"] == "# Созданный\nТекст предложения."

    listed = client.get(f"/api/v1/projects/{project['id']}/documents").json()["documents"]
    card = next(item for item in listed if item["key"] == "docs/created.md")
    assert card["category"] == "reference"
    assert card["tags"] == ["know04"]
    assert card["summary"] == "Итог анализа"
    document_id = card["id"]
    detail = client.get(f"/api/v1/documents/{document_id}").json()["document"]
    assert [link["to_document_id"] for link in detail["links"]] == [target["id"]]
    assert [item["revision_number"] for item in _revisions(client, document_id)] == [1]

    # KNOW-04.1 В4: a replay reports the settled state and adds no revisions.
    replay = _decide(client, csrf, proposal_id, "accept", output["digest"])
    assert replay.status_code == 409
    assert replay.json()["reason_code"] == "already_decided"
    assert [item["revision_number"] for item in _revisions(client, document_id)] == [1]
    assert len(client.get(f"/api/v1/projects/{project['id']}/documents").json()["documents"]) == 2

    assert target["key"] == "docs/base.md"


def test_apply_update_content_reverts_approval_and_keeps_title(
    client, csrf_and_owner, session_factory, settings, gateway
):
    csrf, _ = csrf_and_owner
    make_secretary(client, csrf)
    project = _create_project(client, csrf)
    document = _upload(client, csrf, project["id"], "docs/live.md", "Live doc", "v1")
    approved = client.post(
        f"/api/v1/documents/{document['id']}/approve",
        json={"expected_row_version": 1},
        headers={"X-CSRF-Token": csrf},
    )
    assert approved.status_code == 200, approved.text
    assert approved.json()["document"]["status"] == "approved"

    output = _make_proposal(client, csrf, session_factory, settings, gateway, project["id"], {
        "action": "update_content",
        "key": "docs/live.md",
        "content": "v2 с обновлёнными фактами",
        "rationale": "Раздел про импорт устарел.",
        "sources": [{"type": "document", "key": "docs/live.md"}],
    })
    accepted = _decide(client, csrf, output["proposal_id"], "accept", output["digest"])
    assert accepted.status_code == 201, accepted.text

    proposal = client.get(f"/api/v1/proposals/{output['proposal_id']}").json()["proposal"]
    assert proposal["target_document"]["row_version"] == 3
    assert proposal["base_revision"]["number"] == 1
    assert proposal["base_revision"]["content"] == "v1"
    revisions = _revisions(client, document["id"])
    assert [item["revision_number"] for item in revisions] == [2, 1]
    fresh = client.get(f"/api/v1/documents/{document['id']}").json()["document"]
    assert fresh["title"] == "Live doc"
    assert fresh["status"] == "draft"


def test_apply_update_metadata_and_add_links(
    client, csrf_and_owner, session_factory, settings, gateway
):
    csrf, _ = csrf_and_owner
    make_secretary(client, csrf)
    project = _create_project(client, csrf)
    document = _upload(client, csrf, project["id"], "docs/meta.md", "Meta", "content")
    other = _upload(client, csrf, project["id"], "docs/linked.md", "Linked", "other")
    third = _upload(client, csrf, project["id"], "docs/third.md", "Third", "third")
    client.patch(
        f"/api/v1/documents/{document['id']}",
        json={"links": [other["id"]], "expected_row_version": 1},
        headers={"X-CSRF-Token": csrf},
    )

    metadata_output = _make_proposal(client, csrf, session_factory, settings, gateway, project["id"], {
        "action": "update_metadata",
        "key": "docs/meta.md",
        "metadata": {"title": "Meta renamed", "category": "decision", "tags": ["final"]},
        "rationale": "Документ стал решением.",
        "sources": [{"type": "document", "key": "docs/meta.md"}],
    }, body="Dasha, обнови метаданные.")
    assert metadata_output["appliable"] is True
    decided = _decide(client, csrf, metadata_output["proposal_id"], "accept", metadata_output["digest"])
    assert decided.status_code == 201, decided.text
    card = client.get(f"/api/v1/documents/{document['id']}").json()["document"]
    assert card["title"] == "Meta renamed"
    assert card["category"] == "decision"
    assert card["tags"] == ["final"]
    assert card["row_version"] == 3
    assert [item["revision_number"] for item in _revisions(client, document["id"])] == [1]

    links_output = _make_proposal(client, csrf, session_factory, settings, gateway, project["id"], {
        "action": "add_links",
        "key": "docs/meta.md",
        "links": ["docs/third.md"],
        "rationale": "Связать с новым документом.",
        "sources": [{"type": "document", "key": "docs/meta.md"}],
    }, body="Dasha, добавь связь.")
    decided = _decide(client, csrf, links_output["proposal_id"], "accept", links_output["digest"])
    assert decided.status_code == 201, decided.text
    card = client.get(f"/api/v1/documents/{document['id']}").json()["document"]
    linked_ids = sorted(link["to_document_id"] for link in card["links"])
    assert linked_ids == sorted([other["id"], third["id"]])


def test_apply_conflicts_and_digest_mismatch(
    client, csrf_and_owner, session_factory, settings, gateway, engine
):
    csrf, _ = csrf_and_owner
    make_secretary(client, csrf)
    project = _create_project(client, csrf)
    document = _upload(client, csrf, project["id"], "docs/compete.md", "Compete", "v1")

    output = _make_proposal(client, csrf, session_factory, settings, gateway, project["id"], {
        "action": "update_content",
        "key": "docs/compete.md",
        "content": "новая редакция",
        "rationale": "Актуализация.",
        "sources": [{"type": "document", "key": "docs/compete.md"}],
    })

    wrong = _decide(client, csrf, output["proposal_id"], "accept", "0" * 64)
    assert wrong.status_code == 409
    assert wrong.json()["reason_code"] == "stale_proposal"
    assert client.get(f"/api/v1/proposals/{output['proposal_id']}").json()["proposal"]["status"] == "open"

    # Metadata edit moved row_version without a new revision → conflict.
    moved = client.patch(
        f"/api/v1/documents/{document['id']}",
        json={"summary": "чужая правка", "expected_row_version": 1},
        headers={"X-CSRF-Token": csrf},
    )
    assert moved.status_code == 200, moved.text
    conflict = _decide(client, csrf, output["proposal_id"], "accept", output["digest"])
    assert conflict.status_code == 409
    assert conflict.json()["reason_code"] == "document_conflict"
    assert client.get(f"/api/v1/proposals/{output['proposal_id']}").json()["proposal"]["status"] == "open"

    # A new revision beyond the pinned base → document_changed (row_version
    # is reset synthetically so the base check is what fires).
    revised = client.patch(
        f"/api/v1/documents/{document['id']}",
        json={"content": "чужая редакция", "expected_row_version": 2},
        headers={"X-CSRF-Token": csrf},
    )
    assert revised.status_code == 200, revised.text
    with engine.begin() as connection:
        connection.execute(
            text("UPDATE document SET row_version = 1 WHERE id = :id"),
            {"id": document["id"]},
        )
    changed = _decide(client, csrf, output["proposal_id"], "accept", output["digest"])
    assert changed.status_code == 409
    assert changed.json()["reason_code"] == "document_changed"
    assert client.get(f"/api/v1/proposals/{output['proposal_id']}").json()["proposal"]["status"] == "open"

    # The proposal survives: the owner can reject it after the conflicts.
    rejected = _decide(client, csrf, output["proposal_id"], "reject", output["digest"], rationale="Уже не актуально.")
    assert rejected.status_code == 201, rejected.text
    assert client.get(f"/api/v1/proposals/{output['proposal_id']}").json()["proposal"]["status"] == "rejected"


def test_reject_changes_nothing_and_replay_is_already_decided(
    client, csrf_and_owner, session_factory, settings, gateway
):
    csrf, _ = csrf_and_owner
    make_secretary(client, csrf)
    project = _create_project(client, csrf)
    document = _upload(client, csrf, project["id"], "docs/keep.md", "Keep", "v1")
    output = _make_proposal(client, csrf, session_factory, settings, gateway, project["id"], {
        "action": "update_content",
        "key": "docs/keep.md",
        "content": "v2",
        "rationale": "Не принимать.",
        "sources": [{"type": "document", "key": "docs/keep.md"}],
    })
    rejected = _decide(client, csrf, output["proposal_id"], "reject", output["digest"])
    assert rejected.status_code == 201, rejected.text
    fresh = client.get(f"/api/v1/documents/{document['id']}").json()["document"]
    assert fresh["row_version"] == 1
    assert [item["revision_number"] for item in _revisions(client, document["id"])] == [1]
    replay = _decide(client, csrf, output["proposal_id"], "reject", output["digest"])
    assert replay.status_code == 409
    assert replay.json()["reason_code"] == "already_decided"


def test_git_import_proposal_is_never_applied(
    client, csrf_and_owner, session_factory, settings, gateway, tmp_path
):
    csrf, _ = csrf_and_owner
    make_secretary(client, csrf)
    project = _create_project(client, csrf)
    docs = tmp_path / "gitdocs"
    docs.mkdir()
    (docs / "imported.md").write_text("# Imported\nfrom repo", encoding="utf-8")
    settings.apptrek_docs_path = str(docs)
    imported = client.post(
        f"/api/v1/projects/{project['id']}/documents/import",
        json={},
        headers={"X-CSRF-Token": csrf},
    )
    assert imported.status_code == 200, imported.text

    output = _make_proposal(client, csrf, session_factory, settings, gateway, project["id"], {
        "action": "update_content",
        "key": "gitdocs/imported.md",
        "content": "переписать импортированное",
        "rationale": "Нельзя применять: git-import.",
        "sources": [{"type": "document", "key": "gitdocs/imported.md"}],
    })
    assert output["appliable"] is False
    refused = _decide(client, csrf, output["proposal_id"], "accept", output["digest"])
    assert refused.status_code == 422
    assert refused.json()["reason_code"] == "git_import_read_only"
    assert client.get(f"/api/v1/proposals/{output['proposal_id']}").json()["proposal"]["status"] == "open"


def test_foreign_project_and_non_owner_are_refused(
    client, csrf_and_owner, session_factory, settings, gateway
):
    csrf, _ = csrf_and_owner
    make_secretary(client, csrf)
    project = _create_project(client, csrf)
    _upload(client, csrf, project["id"], "docs/locked.md", "Locked", "v1")
    output = _make_proposal(client, csrf, session_factory, settings, gateway, project["id"], {
        "action": "update_content",
        "key": "docs/locked.md",
        "content": "v2",
        "rationale": "Проверка доступа.",
        "sources": [{"type": "document", "key": "docs/locked.md"}],
    })
    proposal_id = output["proposal_id"]

    outsider = _create_participant(
        client, csrf, handle="outsider", email="out@example.com", password=OTHER_PASSWORD
    )
    member = _create_participant(
        client, csrf, handle="plainmember", email="plain@example.com", password=OTHER_PASSWORD
    )
    assert _add_member(client, csrf, project_id=project["id"],
                       participant_id=member, role="member").status_code == 201

    outsider_csrf = _login(client, email="out@example.com", password=OTHER_PASSWORD)
    foreign_get = client.get(
        f"/api/v1/proposals/{proposal_id}",
        headers={"X-CSRF-Token": outsider_csrf},
    )
    assert foreign_get.status_code == 404
    foreign_decision = client.post(
        f"/api/v1/proposals/{proposal_id}/decisions",
        headers={"X-CSRF-Token": outsider_csrf},
        json={"decision": "accept", "rationale": "x", "document_digest": output["digest"]},
    )
    assert foreign_decision.status_code == 404

    member_csrf = _login(client, email="plain@example.com", password=OTHER_PASSWORD)
    member_decision = client.post(
        f"/api/v1/proposals/{proposal_id}/decisions",
        headers={"X-CSRF-Token": member_csrf},
        json={"decision": "accept", "rationale": "x", "document_digest": output["digest"]},
    )
    assert member_decision.status_code == 403

    # Back to the owner session: the owner still can decide.
    csrf = _login(client, email=OWNER_EMAIL, password=OWNER_PASSWORD)
    accepted = _decide(client, csrf, proposal_id, "accept", output["digest"])
    assert accepted.status_code == 201, accepted.text


def _login(client, *, email, password):
    from test_colleague_runtime_integration import _login as base_login

    return base_login(client, email=email, password=password)


def test_defer_reopen_lifecycle(
    client, csrf_and_owner, session_factory, settings, gateway
):
    csrf, _ = csrf_and_owner
    make_secretary(client, csrf)
    project = _create_project(client, csrf)
    _upload(client, csrf, project["id"], "docs/deferred.md", "Deferred", "v1")
    output = _make_proposal(client, csrf, session_factory, settings, gateway, project["id"], {
        "action": "update_content",
        "key": "docs/deferred.md",
        "content": "v2",
        "rationale": "Рассмотреть позже.",
        "sources": [{"type": "document", "key": "docs/deferred.md"}],
    })
    proposal_id = output["proposal_id"]
    state_headers = {"X-CSRF-Token": csrf}

    deferred = client.post(
        f"/api/v1/proposals/{proposal_id}/defer",
        headers=state_headers,
        json={"rationale": "Нет времени смотреть."},
    )
    assert deferred.status_code == 200, deferred.text
    assert deferred.json()["proposal"]["status"] == "deferred"

    decided = _decide(client, csrf, proposal_id, "accept", output["digest"])
    assert decided.status_code == 409
    assert decided.json()["reason_code"] == "invalid_proposal_state"
    rejected = _decide(client, csrf, proposal_id, "reject", output["digest"])
    assert rejected.status_code == 409
    assert rejected.json()["reason_code"] == "invalid_proposal_state"

    twice = client.post(
        f"/api/v1/proposals/{proposal_id}/defer",
        headers=state_headers,
        json={"rationale": "Ещё раз."},
    )
    assert twice.status_code == 409
    assert twice.json()["reason_code"] == "invalid_proposal_state"

    reopened = client.post(
        f"/api/v1/proposals/{proposal_id}/reopen",
        headers=state_headers,
        json={"rationale": "Возвращаемся к рассмотрению."},
    )
    assert reopened.status_code == 200, reopened.text
    assert reopened.json()["proposal"]["status"] == "open"

    again = client.post(
        f"/api/v1/proposals/{proposal_id}/reopen",
        headers=state_headers,
        json={"rationale": "Повторно."},
    )
    assert again.status_code == 409
    assert again.json()["reason_code"] == "invalid_proposal_state"

    accepted = _decide(client, csrf, proposal_id, "accept", output["digest"])
    assert accepted.status_code == 201, accepted.text
    fresh = client.get(f"/api/v1/proposals/{proposal_id}").json()["proposal"]
    assert fresh["status"] == "accepted"


def test_deferred_events_and_audit_are_content_free(
    client, csrf_and_owner, session_factory, settings, gateway
):
    from app.models.pipeline import OutboxEvent
    from app.models.audit import AuditEvent

    csrf, _ = csrf_and_owner
    make_secretary(client, csrf)
    project = _create_project(client, csrf)
    _upload(client, csrf, project["id"], "docs/events.md", "Events", "v1")
    output = _make_proposal(client, csrf, session_factory, settings, gateway, project["id"], {
        "action": "update_content",
        "key": "docs/events.md",
        "content": "v2 с длинным секретным содержимым",
        "rationale": "Проверка приватности событий.",
        "sources": [{"type": "document", "key": "docs/events.md"}],
    })
    proposal_id = output["proposal_id"]
    deferred = client.post(
        f"/api/v1/proposals/{proposal_id}/defer",
        headers={"X-CSRF-Token": csrf},
        json={"rationale": "Позже."},
    )
    assert deferred.status_code == 200, deferred.text
    reopened = client.post(
        f"/api/v1/proposals/{proposal_id}/reopen",
        headers={"X-CSRF-Token": csrf},
        json={"rationale": "Смотрю."},
    )
    assert reopened.status_code == 200, reopened.text

    with session_factory() as db:
        events = db.scalars(
            select_event_types(project["id"])
        ).all()
        audits = db.scalars(
            select_audit_actions(project["id"])
        ).all()
    assert "proposal.deferred" in events
    assert "proposal.reopened" in events
    for event_type in ("proposal.deferred", "proposal.reopened"):
        with session_factory() as db:
            payload = db.scalar(
                select_event_payload(project["id"], event_type)
            )
        assert set(payload) <= {"proposal_id", "discussion_id", "status"}
    for action in ("proposal.defer", "proposal.reopen"):
        assert action in audits
    blob = repr(events) + repr(audits)
    assert "секретным содержимым" not in blob
    assert "Проверка приватности" not in blob


def test_migration_0052_downgrade_guard(
    client, csrf_and_owner, session_factory, settings, gateway, postgres_url
):
    """The 0052 downgrade refuses to run while v2/deferred proposals exist."""
    import os
    from pathlib import Path

    from alembic import command
    from alembic.config import Config

    csrf, _ = csrf_and_owner
    make_secretary(client, csrf)
    project = _create_project(client, csrf)
    _upload(client, csrf, project["id"], "docs/guard.md", "Guard", "v1")
    output = _make_proposal(client, csrf, session_factory, settings, gateway, project["id"], {
        "action": "update_content",
        "key": "docs/guard.md",
        "content": "v2",
        "rationale": "Сторожевой даунгрейд.",
        "sources": [{"type": "document", "key": "docs/guard.md"}],
    })
    deferred = client.post(
        f"/api/v1/proposals/{output['proposal_id']}/defer",
        headers={"X-CSRF-Token": csrf},
        json={"rationale": "Отложено."},
    )
    assert deferred.status_code == 200, deferred.text

    previous_url = os.environ.get("DATABASE_URL")
    os.environ["DATABASE_URL"] = postgres_url
    config = Config(str(Path(__file__).resolve().parents[1] / "alembic.ini"))
    try:
        with pytest.raises(RuntimeError, match="deferred"):
            command.downgrade(config, "0052_know04_secretary_channel")
        command.upgrade(config, "head")
    finally:
        if previous_url is None:
            os.environ.pop("DATABASE_URL", None)
        else:
            os.environ["DATABASE_URL"] = previous_url


def select_event_types(project_id):
    from sqlalchemy import select
    from app.models.pipeline import OutboxEvent

    return select(OutboxEvent.event_type).where(
        OutboxEvent.project_id == uuid.UUID(project_id)
    )


def select_event_payload(project_id, event_type):
    from sqlalchemy import select
    from app.models.pipeline import OutboxEvent

    return select(OutboxEvent.payload).where(
        OutboxEvent.project_id == uuid.UUID(project_id),
        OutboxEvent.event_type == event_type,
    ).order_by(OutboxEvent.id.desc()).limit(1)


def select_audit_actions(project_id):
    from sqlalchemy import select
    from app.models.audit import AuditEvent

    return select(AuditEvent.action).where(
        AuditEvent.project_id == uuid.UUID(project_id)
    )


def test_channel_proposals_list_access_and_privacy(
    client, csrf_and_owner, session_factory, settings, gateway
):
    csrf, owner = csrf_and_owner
    make_secretary(client, csrf)
    project, _people = _project_with_people(client, csrf, owner, slug="proplist")
    _upload(client, csrf, project["id"], "docs/list.md", "List", "v1")
    output = _make_proposal(client, csrf, session_factory, settings, gateway, project["id"], {
        "action": "update_content",
        "key": "docs/list.md",
        "content": "v2",
        "rationale": "Список предложений канала.",
        "sources": [{"type": "document", "key": "docs/list.md"}],
    })
    proposal_id = output["proposal_id"]
    path = channel_path(project["id"]) + "/proposals"

    listed = client.get(path)
    assert listed.status_code == 200, listed.text
    rows = listed.json()["proposals"]
    assert [row["id"] for row in rows] == [proposal_id]
    row = rows[0]
    assert row["status"] == "open"
    assert row["knowledge"]["action"] == "update_content"
    assert row["knowledge"]["digest"] == output["digest"]
    assert row["knowledge"]["sources"]
    assert "content" not in row

    _login(client, email="lead@example.com", password=OTHER_PASSWORD)
    lead_view = client.get(path)
    assert lead_view.status_code == 200, lead_view.text
    assert [item["id"] for item in lead_view.json()["proposals"]] == [proposal_id]

    _login(client, email="plain@example.com", password=OTHER_PASSWORD)
    assert client.get(path).status_code == 404
    _login(client, email="watcher@example.com", password=OTHER_PASSWORD)
    assert client.get(path).status_code == 404
    _login(client, email="outsider@example.com", password=OTHER_PASSWORD)
    assert client.get(path).status_code == 404


def test_channel_proposals_empty_and_project_isolated(
    client, csrf_and_owner, session_factory, settings, gateway, engine
):
    csrf, _ = csrf_and_owner
    make_secretary(client, csrf)
    alpha = _create_project(client, csrf, slug="alpha-list")
    beta = _create_project(client, csrf, slug="beta-list")
    beta_path = channel_path(beta["id"]) + "/proposals"

    # The channel does not exist yet: an empty list and no channel created.
    empty = client.get(beta_path)
    assert empty.status_code == 200 and empty.json() == {"proposals": []}
    with engine.connect() as conn:
        assert conn.scalar(text(
            "select count(*) from discussion where project_id = :p"), {"p": beta["id"]}) == 0

    _upload(client, csrf, alpha["id"], "docs/base-alpha.md", "Base alpha", "base")
    _upload(client, csrf, beta["id"], "docs/base-beta.md", "Base beta", "base")
    out_alpha = _make_proposal(client, csrf, session_factory, settings, gateway, alpha["id"], {
        "action": "create_document",
        "key": "docs/alpha.md",
        "title": "Альфа",
        "content": "# Альфа",
        "rationale": "Только альфа.",
        "sources": [{"type": "document", "key": "docs/base-alpha.md"}],
    })
    out_beta = _make_proposal(client, csrf, session_factory, settings, gateway, beta["id"], {
        "action": "create_document",
        "key": "docs/beta.md",
        "title": "Бета",
        "content": "# Бета",
        "rationale": "Только бета.",
        "sources": [{"type": "document", "key": "docs/base-beta.md"}],
    })
    alpha_rows = client.get(channel_path(alpha["id"]) + "/proposals").json()["proposals"]
    beta_rows = client.get(beta_path).json()["proposals"]
    assert [row["id"] for row in alpha_rows] == [out_alpha["proposal_id"]]
    assert [row["id"] for row in beta_rows] == [out_beta["proposal_id"]]


def test_channel_proposals_reflect_defer(
    client, csrf_and_owner, session_factory, settings, gateway
):
    csrf, _ = csrf_and_owner
    make_secretary(client, csrf)
    project = _create_project(client, csrf)
    _upload(client, csrf, project["id"], "docs/defer-list.md", "Defer list", "v1")
    output = _make_proposal(client, csrf, session_factory, settings, gateway, project["id"], {
        "action": "update_content",
        "key": "docs/defer-list.md",
        "content": "v2",
        "rationale": "Отложить и увидеть в списке.",
        "sources": [{"type": "document", "key": "docs/defer-list.md"}],
    })
    proposal_id = output["proposal_id"]
    path = channel_path(project["id"]) + "/proposals"
    assert [row["status"] for row in client.get(path).json()["proposals"]] == ["open"]

    deferred = client.post(
        f"/api/v1/proposals/{proposal_id}/defer",
        headers={"X-CSRF-Token": csrf},
        json={"rationale": "Нет времени смотреть."},
    )
    assert deferred.status_code == 200, deferred.text
    rows = client.get(path).json()["proposals"]
    assert [row["id"] for row in rows] == [proposal_id]
    assert [row["status"] for row in rows] == ["deferred"]
