"""Concurrency regression tests for project ideas over independent DB connections.

Each writer runs in its own thread with its own Session/connection. While one
connection holds the idea row lock (``SELECT ... FOR UPDATE``), the service
writers block and then evaluate ``expected_version`` against the committed row,
so a stale writer receives ``409 stale_version`` instead of overwriting a
fresh decision.
"""

import threading
import time
import uuid
from datetime import datetime, timezone

import pytest
from sqlalchemy import create_engine, text

from app.core.errors import DomainError
from app.models.participant import Participant
from app.services import ideas as service
from test_task_submissions_list_integration import (
    _add_member, _bootstrap, _clean_database, _create_participant, _create_project,
    app, client, settings,
)

pytestmark = pytest.mark.integration
API = "/api/v1"


def _seed_idea(client):
    csrf, owner_id = _bootstrap(client)
    alpha = _create_project(client, csrf)["id"]
    idea = client.post(
        f"{API}/projects/{alpha}/ideas", headers={"X-CSRF-Token": csrf},
        json={"title": "Concurrent idea"},
    ).json()["idea"]
    return csrf, owner_id, alpha, idea


def _now():
    return datetime.now(timezone.utc)


def _run_in_thread(app, actor_id, func):
    outcome = {}

    def target():
        with app.state.sessionmaker() as db:
            actor = db.get(Participant, uuid.UUID(actor_id))
            try:
                func(db, actor)
                db.commit()
                outcome["result"] = "ok"
            except DomainError as exc:
                db.rollback()
                outcome["result"] = (exc.status_code, exc.reason_code)

    thread = threading.Thread(target=target)
    thread.start()
    return thread, outcome


def _hold_idea_lock(postgres_url, idea_id):
    engine = create_engine(postgres_url)
    holder = engine.connect()
    tx = holder.begin()
    holder.execute(text("SELECT id FROM idea WHERE id = :id FOR UPDATE"), {"id": idea_id})
    return engine, holder, tx


def test_edit_waits_for_row_lock_and_rejects_stale_version(client, app, postgres_url):
    _csrf, owner_id, _alpha, idea = _seed_idea(client)
    engine, holder, tx = _hold_idea_lock(postgres_url, idea["id"])
    try:
        thread, outcome = _run_in_thread(
            app, owner_id,
            lambda db, actor: service.update_idea(
                db, actor=actor, idea_id=uuid.UUID(idea["id"]), expected_version=1,
                values={"title": "Правка из параллельногоwriter"},
                now=_now(), request_id="concurrent-edit", ip="127.0.0.1",
            ),
        )
        time.sleep(0.5)
        # writer обязан ждать блокировку строки, а не проскочить проверку версии
        assert thread.is_alive(), "writer must wait for the idea row lock"
        assert not outcome

        # Пока writer ждёт, строка меняется и версия становится 2.
        holder.execute(
            text("UPDATE idea SET title = :title, version = version + 1 WHERE id = :id"),
            {"title": "Обновлено под блокировкой", "id": idea["id"]},
        )
        tx.commit()
        thread.join(10)
    finally:
        holder.close()
        engine.dispose()

    assert outcome["result"] == (409, "stale_version")
    detail = client.get(f"{API}/ideas/{idea['id']}").json()["idea"]
    assert (detail["title"], detail["version"]) == ("Обновлено под блокировкой", 2)


def test_concurrent_first_comment_and_decision_serialize(client, app, postgres_url):
    csrf, owner_id, alpha, idea = _seed_idea(client)
    member_id = _create_participant(client, csrf)
    _add_member(client, csrf, project_id=alpha, participant_id=member_id)

    engine, holder, tx = _hold_idea_lock(postgres_url, idea["id"])
    try:
        comment_thread, comment_outcome = _run_in_thread(
            app, member_id,
            lambda db, actor: service.add_message(
                db, actor=actor, idea_id=uuid.UUID(idea["id"]), body="Первый отзыв",
                now=_now(), request_id="concurrent-comment", ip="127.0.0.1",
            ),
        )
        decision_thread, decision_outcome = _run_in_thread(
            app, owner_id,
            lambda db, actor: service.decide_idea(
                db, actor=actor, idea_id=uuid.UUID(idea["id"]), expected_version=1,
                status="matured", note=None, linked_task_id=None,
                now=_now(), request_id="concurrent-decision", ip="127.0.0.1",
            ),
        )
        time.sleep(0.5)
        assert comment_thread.is_alive() and decision_thread.is_alive()
        # Снимаем внешнюю блокировку без изменений: оба писателя соревнуются.
        tx.rollback()
        comment_thread.join(10)
        decision_thread.join(10)
    finally:
        holder.close()
        engine.dispose()

    # Комментарий не использует expected_version и всегда проходит; решение
    # либо выигрывает гонку, либо получает stale_version. В любом случае
    # первый комментарий и решение не теряют инкремент версии.
    assert comment_outcome["result"] == "ok"
    detail = client.get(f"{API}/ideas/{idea['id']}").json()
    assert detail["idea"]["version"] == 2
    assert len(detail["messages"]) == 1
    if decision_outcome["result"] == "ok":
        assert detail["idea"]["status"] == "matured"
        assert [item["status"] for item in detail["decisions"]] == ["matured"]
    else:
        assert decision_outcome["result"] == (409, "stale_version")
        assert detail["idea"]["status"] == "discussing"
        assert detail["decisions"] == []


def test_concurrent_decisions_accept_exactly_one(client, app, postgres_url):
    _csrf, owner_id, _alpha, idea = _seed_idea(client)
    engine, holder, tx = _hold_idea_lock(postgres_url, idea["id"])
    try:
        matured_thread, matured_outcome = _run_in_thread(
            app, owner_id,
            lambda db, actor: service.decide_idea(
                db, actor=actor, idea_id=uuid.UUID(idea["id"]), expected_version=1,
                status="matured", note=None, linked_task_id=None,
                now=_now(), request_id="decision-a", ip="127.0.0.1",
            ),
        )
        accepted_thread, accepted_outcome = _run_in_thread(
            app, owner_id,
            lambda db, actor: service.decide_idea(
                db, actor=actor, idea_id=uuid.UUID(idea["id"]), expected_version=1,
                status="accepted", note="Приняли", linked_task_id=None,
                now=_now(), request_id="decision-b", ip="127.0.0.1",
            ),
        )
        time.sleep(0.5)
        assert matured_thread.is_alive() and accepted_thread.is_alive()
        tx.rollback()
        matured_thread.join(10)
        accepted_thread.join(10)
    finally:
        holder.close()
        engine.dispose()

    results = sorted([matured_outcome["result"], accepted_outcome["result"]], key=str)
    assert results.count("ok") == 1, results
    assert [(409, "stale_version")] == [r for r in results if r != "ok"], results
    detail = client.get(f"{API}/ideas/{idea['id']}").json()
    assert detail["idea"]["version"] == 2
    assert len(detail["decisions"]) == 1
    assert detail["decisions"][0]["status"] == detail["idea"]["status"]
