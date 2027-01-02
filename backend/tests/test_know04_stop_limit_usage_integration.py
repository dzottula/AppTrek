"""KNOW-04.2 stage 6b: secretary stop switch, own step limit, usage accounting.

Requires a real PostgreSQL (``APPTREK_IT=1``); the model provider is the
scripted local gateway. F2 pins the separate 12-step secretary tool loop and
the human block phrases. F3 pins the per-turn usage aggregate over
``model_run.chat_run_id`` (calls, tokens, cost, errors). F1 covers the
per-run stop switch: before the turn starts, during the model request,
between tool steps, and the endpoint's access/generation/idempotency races.
Everything runs through the API or the runtime service, no real time.
"""
import json
import uuid

import httpx
import pytest
from sqlalchemy import select, text

from app.models.gateway import ModelRun
from app.models.pipeline import OutboxEvent
from app.services import colleague_runtime as runtime
from app.services import secretary_chat as svc

from test_colleague_runtime_integration import (
    FAKE_BASE_URL, MODEL, ScriptedGateway,
    _clean_database, _agent, _create_colleague, _create_discussion,
    _create_project, _post_message, _run_worker, _tool,
    app, client, csrf_and_owner, engine, gateway, session_factory, settings,
)
from test_secretary_chat_integration import (
    OTHER_PASSWORD, _project_with_people, channel_path, headers, make_secretary,
)

pytestmark = pytest.mark.integration

STOP_PHRASE = "Ход остановлен. Автоматический ответ не сформирован."
MAX_STEPS_PHRASE = "лимит шагов"
CODED_PHRASE = "переведён в ручной режим"


@pytest.fixture(autouse=True)
def _clean_run_stops(engine):
    """The shared truncate list does not know the new FK-less stop table."""
    yield
    with engine.begin() as connection:
        connection.execute(text("DELETE FROM colleague_run_stop"))


def _path(client, csrf, project_id):
    path = channel_path(project_id)
    assert client.get(path).status_code == 200
    return path


def _send(client, csrf, project_id, body="Dasha, изучи материалы."):
    path = _path(client, csrf, project_id)
    sent = client.post(path + "/messages", headers=headers(csrf), json={"body": body})
    assert sent.status_code == 201, sent.text
    turn = sent.json()["turns"][0]
    return turn["id"], turn["generation"]


def _stop(client, csrf, project_id, run_id, generation):
    return client.post(
        f"/api/v1/projects/{project_id}/secretary/channel/turns/{run_id}/stop",
        headers={"X-CSRF-Token": csrf},
        json={"generation": generation},
    )


def _arm_stop(session_factory, project_id, run_id):
    """Record the stop switch from a second session, as the endpoint does."""
    from app.models.colleague_runtime import ColleagueRun

    with session_factory() as db:
        run = db.get(ColleagueRun, uuid.UUID(run_id))
        svc.request_stop(db, project_id=uuid.UUID(project_id), run=run, actor_id=None)
        db.commit()


def _execute(session_factory, settings, run_id, gateway):
    with session_factory() as db:
        run = runtime.execute_run(db, run_id=uuid.UUID(run_id), settings=settings,
                                  transport=httpx.MockTransport(gateway.handler))
        status, code = run.status, run.error_code
        # The worker commits the turn's effects; so does this direct call.
        db.commit()
    return status, code


def _channel_turn(client, csrf, project_id):
    view = client.get(_path(client, csrf, project_id)).json()
    return view, view["turns"][-1]


def _upload(client, csrf, project_id, key, title, content):
    made = client.post(
        f"/api/v1/projects/{project_id}/documents",
        json={"key": key, "title": title, "content": content},
        headers={"X-CSRF-Token": csrf},
    )
    assert made.status_code == 201, made.text
    return made.json()["document"]


def _create_args(source_key):
    return {
        "action": "create_document",
        "key": "kb/stopped.md",
        "title": "Остановленный документ",
        "content": "Этого документа быть не должно.",
        "rationale": "Проверка остановки хода.",
        "sources": [{"type": "document", "key": source_key}],
    }


# --- F2: the separate secretary step limit ---------------------------------


def test_limits_defaults(settings):
    assert settings.secretary_tool_max_steps == 12
    assert settings.colleague_tool_max_steps == 6


def test_secretary_answers_on_twelfth_step(client, csrf_and_owner, session_factory,
                                           settings, gateway):
    csrf, _ = csrf_and_owner
    make_secretary(client, csrf)
    project = _create_project(client, csrf)
    gateway.queue = [
        {"tool_calls": [_tool("list_documents", {}, call_id=f"c{i}")]}
        for i in range(11)
    ]
    gateway.queue.append({"content": "Готово: собрала обзор за двенадцать шагов."})
    run_id, _ = _send(client, csrf, project["id"])
    _run_worker(session_factory, settings, gateway)
    detail = client.get(f"/api/v1/runs/{run_id}").json()
    assert detail["run"]["status"] == "completed"
    assert len(gateway.calls) == 12
    view, turn = _channel_turn(client, csrf, project["id"])
    assert turn["status"] == "completed"
    assert any("Готово: собрала обзор" in message["body"] for message in view["messages"])


def test_secretary_twelve_tool_steps_block_with_human_phrase(
    client, csrf_and_owner, session_factory, settings, gateway
):
    csrf, _ = csrf_and_owner
    make_secretary(client, csrf)
    project = _create_project(client, csrf)
    gateway.queue = [
        {"tool_calls": [_tool("list_documents", {}, call_id=f"c{i}")]}
        for i in range(12)
    ]
    run_id, _ = _send(client, csrf, project["id"])
    _run_worker(session_factory, settings, gateway)
    detail = client.get(f"/api/v1/runs/{run_id}").json()
    assert detail["run"]["status"] == "blocked"
    assert detail["run"]["error_code"] == "max_steps"
    view, turn = _channel_turn(client, csrf, project["id"])
    assert turn["status"] == "blocked" and turn["reason"] == "max_steps"
    block = [m for m in view["messages"] if MAX_STEPS_PHRASE in m["body"]]
    assert len(block) == 1
    assert CODED_PHRASE not in block[0]["body"]
    assert turn["usage"]["calls"] == 12


def test_ordinary_colleague_keeps_six_steps(client, csrf_and_owner, session_factory,
                                            settings, gateway):
    csrf, _ = csrf_and_owner
    _agent(client, csrf)
    project = _create_project(client, csrf)
    discussion = _create_discussion(client, csrf, project["id"])
    gateway.queue = [
        {"tool_calls": [_tool("list_tasks", {}, call_id=f"c{i}")]}
        for i in range(6)
    ]
    _post_message(client, csrf, discussion["id"], "@alice собери задачи")
    _run_worker(session_factory, settings, gateway)
    runs = client.get(f"/api/v1/discussions/{discussion['id']}/runs").json()["runs"]
    assert runs[-1]["status"] == "blocked"
    assert runs[-1]["error_code"] == "max_steps"
    # The ordinary discussion keeps the coded manual-mode text.
    view = client.get(f"/api/v1/discussions/{discussion['id']}/messages").json()
    bodies = [m["body"] for m in view["messages"]]
    assert any(CODED_PHRASE in body and "max_steps" in body for body in bodies)
    assert not any(MAX_STEPS_PHRASE in body for body in bodies)


# --- F3: usage accounting over chat_run_id ---------------------------------


def test_usage_aggregates_two_calls(client, csrf_and_owner, session_factory,
                                    settings, gateway):
    csrf, _ = csrf_and_owner
    secretary = make_secretary(client, csrf)
    project = _create_project(client, csrf)
    gateway.queue = [
        {"tool_calls": [_tool("list_documents", {}, call_id="c1")]},
        {"content": "Два вызова, одна сводка."},
    ]
    run_id, _ = _send(client, csrf, project["id"])
    _run_worker(session_factory, settings, gateway)
    view, turn = _channel_turn(client, csrf, project["id"])
    usage = turn["usage"]
    assert usage["calls"] == 2 and usage["status"] == "ok"
    # The scripted provider reports 10/5 per call; the aggregate sums both.
    assert usage["prompt_tokens"] == 20 and usage["completion_tokens"] == 10
    assert usage["cost_amount"] == "0.000000" and usage["currency"] == "USD"
    assert usage["cost_unknown"] is False and usage["error_code"] is None
    assert isinstance(usage["latency_ms"], int)
    with session_factory() as db:
        rows = db.scalars(select(ModelRun).where(
            ModelRun.chat_run_id == uuid.UUID(run_id))).all()
    assert len(rows) == 2
    assert all(str(row.colleague_id) == secretary["id"] for row in rows)
    assert all(str(row.project_id) == project["id"] for row in rows)
    assert all(row.chat_run_id == uuid.UUID(run_id) for row in rows)


def _make_secretary_unknown_cost(client, csrf):
    provider = client.post(
        "/api/v1/model-providers",
        json={"name": "Local unknown", "base_url": FAKE_BASE_URL,
              "allow_unknown_cost": True, "unknown_cost_reserve": 1},
        headers={"X-CSRF-Token": csrf},
    ).json()["provider"]
    config = client.post(
        "/api/v1/model-configs",
        json={"provider_id": provider["id"], "model_id": MODEL,
              "display_name": MODEL},
        headers={"X-CSRF-Token": csrf},
    ).json()["config"]
    colleague = _create_colleague(client, csrf, config["id"], handle="dasha")
    response = client.put("/api/v1/roles/secretary", headers=headers(csrf),
                          json={"previous": None, "candidate": colleague["id"],
                                "version": 0})
    assert response.status_code == 200, response.text
    return response.json()["colleague"]


def test_usage_unknown_cost_is_not_zero(client, csrf_and_owner, session_factory,
                                        settings, gateway):
    csrf, _ = csrf_and_owner
    _make_secretary_unknown_cost(client, csrf)
    project = _create_project(client, csrf)
    gateway.queue = [{"content": "Ответ при неизвестной цене."}]
    run_id, _ = _send(client, csrf, project["id"])
    _run_worker(session_factory, settings, gateway)
    _, turn = _channel_turn(client, csrf, project["id"])
    usage = turn["usage"]
    assert usage["calls"] == 1
    assert usage["cost_unknown"] is True and usage["cost_amount"] is None
    assert usage["prompt_tokens"] == 10 and usage["completion_tokens"] == 5


class _NoUsageGateway(ScriptedGateway):
    """Scripted endpoint that never reports token usage."""

    def handler(self, request: httpx.Request) -> httpx.Response:
        payload = json.loads(request.content)
        self.calls.append(payload)
        item = self.queue.pop(0) if self.queue else {"content": "ok"}
        message = {"role": "assistant"}
        if item.get("content") is not None:
            message["content"] = item["content"]
        if item.get("tool_calls"):
            message["tool_calls"] = item["tool_calls"]
        return httpx.Response(200, json={"model": MODEL, "choices": [{"message": message}]})


def test_usage_missing_tokens_are_none_not_zero(client, csrf_and_owner,
                                                session_factory, settings):
    csrf, _ = csrf_and_owner
    make_secretary(client, csrf)
    project = _create_project(client, csrf)
    bare = _NoUsageGateway()
    bare.queue = [{"content": "Ответ без отчёта о токенах."}]
    run_id, _ = _send(client, csrf, project["id"])
    _run_worker(session_factory, settings, bare)
    _, turn = _channel_turn(client, csrf, project["id"])
    usage = turn["usage"]
    assert usage["calls"] == 1 and usage["status"] == "ok"
    assert usage["prompt_tokens"] is None and usage["completion_tokens"] is None
    assert usage["cost_unknown"] is True and usage["cost_amount"] is None


def test_provider_error_counts_in_usage(client, csrf_and_owner, session_factory,
                                        settings, gateway):
    csrf, _ = csrf_and_owner
    secretary = make_secretary(client, csrf)
    project = _create_project(client, csrf)
    gateway.queue = [
        {"tool_calls": [_tool("list_documents", {}, call_id="c1")]},
        {"content": "Никогда не вернётся."},
    ]

    def fail_from_second_call(count):
        if count >= 2:
            gateway.fail_status = 500

    gateway.after_call = fail_from_second_call
    run_id, _ = _send(client, csrf, project["id"])
    _run_worker(session_factory, settings, gateway)
    detail = client.get(f"/api/v1/runs/{run_id}").json()
    assert detail["run"]["status"] == "blocked"
    assert detail["run"]["error_code"] == "model_unavailable"
    _, turn = _channel_turn(client, csrf, project["id"])
    usage = turn["usage"]
    # Both journalled calls count, the failed one last.
    assert usage["calls"] == 2
    assert usage["status"] == "error" and usage["error_code"] == "http_500"
    # The failed second call reported no tokens: the aggregate stays None
    # instead of summing partial data.
    assert usage["prompt_tokens"] is None and usage["completion_tokens"] is None
    with session_factory() as db:
        rows = db.scalars(select(ModelRun).where(
            ModelRun.chat_run_id == uuid.UUID(run_id))).all()
    assert len(rows) == 2
    assert [row.status for row in rows] == ["ok", "error"]
    assert all(str(row.colleague_id) == secretary["id"] for row in rows)
    assert all(str(row.project_id) == project["id"] for row in rows)


# --- F1: the per-run stop switch -------------------------------------------


def test_stop_before_worker_starts(client, csrf_and_owner, session_factory,
                                   settings, gateway, engine):
    csrf, _ = csrf_and_owner
    make_secretary(client, csrf)
    project = _create_project(client, csrf)
    gateway.queue = [{"content": "Поздний ответ, который не должен появиться."}]
    run_id, generation = _send(client, csrf, project["id"])
    stopped = _stop(client, csrf, project["id"], run_id, generation)
    assert stopped.status_code == 200, stopped.text
    assert stopped.json()["status"] == "queued"
    assert stopped.json()["stop_requested"] is True
    with engine.begin() as conn:
        rows = conn.execute(text(
            "select requested_by from colleague_run_stop where run_id = :r"),
            {"r": uuid.UUID(run_id)}).all()
    assert len(rows) == 1
    status, code = _execute(session_factory, settings, run_id, gateway)
    assert (status, code) == ("blocked", "turn_stopped")
    # The transport was never reached: the queued turn died before any call.
    assert gateway.calls == []
    view, turn = _channel_turn(client, csrf, project["id"])
    assert view["messages"][-1]["body"] == STOP_PHRASE
    assert turn["status"] == "blocked" and turn["reason"] == "turn_stopped"
    assert turn["stop_requested"] is True
    assert turn["usage"] is None
    with session_factory() as db:
        events = db.scalars(select(OutboxEvent.event_type).where(
            OutboxEvent.project_id == uuid.UUID(project["id"]))).all()
    assert "secretary.channel_changed" in events
    with engine.begin() as conn:
        audits = conn.scalar(text(
            "select count(*) from audit_event where action = 'secretary.turn.stop'"))
    assert audits == 1


def test_stop_during_model_request_discards_result(
    client, csrf_and_owner, session_factory, settings, gateway
):
    csrf, _ = csrf_and_owner
    make_secretary(client, csrf)
    project = _create_project(client, csrf)
    _upload(client, csrf, project["id"], "kb/src.md", "Источник", "Проверочный материал.")
    gateway.queue = [{"tool_calls": [
        _tool("propose_document_change", _create_args("kb/src.md"), call_id="c1")]}]
    run_id, _ = _send(client, csrf, project["id"])
    gateway.after_call = lambda n: (
        _arm_stop(session_factory, project["id"], run_id) if n == 1 else None)
    status, code = _execute(session_factory, settings, run_id, gateway)
    assert (status, code) == ("blocked", "turn_stopped")
    detail = client.get(f"/api/v1/runs/{run_id}").json()
    assert detail["tool_calls"] == []
    proposals = client.get(
        _path(client, csrf, project["id"]) + "/proposals").json()["proposals"]
    assert proposals == []
    documents = client.get(
        f"/api/v1/projects/{project['id']}/documents").json()["documents"]
    assert all(doc["key"] != "kb/stopped.md" for doc in documents)
    view, turn = _channel_turn(client, csrf, project["id"])
    assert view["messages"][-1]["body"] == STOP_PHRASE
    assert all("Этого документа быть не должно" not in m["body"]
               for m in view["messages"])
    # The discarded provider answer still counts as one journalled call.
    assert turn["usage"]["calls"] == 1
    with session_factory() as db:
        rows = db.scalars(select(ModelRun).where(
            ModelRun.chat_run_id == uuid.UUID(run_id))).all()
    assert len(rows) == 1 and rows[0].status == "ok"
    assert rows[0].chat_run_id == uuid.UUID(run_id)


def test_stop_between_tool_steps(client, csrf_and_owner, session_factory,
                                 settings, gateway):
    csrf, _ = csrf_and_owner
    make_secretary(client, csrf)
    project = _create_project(client, csrf)
    _upload(client, csrf, project["id"], "kb/src.md", "Источник", "Проверочный материал.")
    gateway.queue = [
        {"tool_calls": [
            _tool("list_documents", {}, call_id="c1"),
            _tool("read_document", {"key": "kb/src.md"}, call_id="c2"),
        ]},
        {"tool_calls": [
            _tool("propose_document_change", _create_args("kb/src.md"), call_id="c3")]},
    ]
    run_id, _ = _send(client, csrf, project["id"])
    gateway.after_call = lambda n: (
        _arm_stop(session_factory, project["id"], run_id) if n == 2 else None)
    status, code = _execute(session_factory, settings, run_id, gateway)
    assert (status, code) == ("blocked", "turn_stopped")
    detail = client.get(f"/api/v1/runs/{run_id}").json()
    # Step 1 ran fully (both read tools); step 2 dispatched nothing.
    assert [(call["step"], call["tool_name"], call["allowed"])
            for call in detail["tool_calls"]] == [
        (1, "list_documents", True), (1, "read_document", True)]
    proposals = client.get(
        _path(client, csrf, project["id"]) + "/proposals").json()["proposals"]
    assert proposals == []
    _, turn = _channel_turn(client, csrf, project["id"])
    assert turn["usage"]["calls"] == 2
    view = client.get(_path(client, csrf, project["id"])).json()
    assert view["messages"][-1]["body"] == STOP_PHRASE


def test_stop_after_completion_is_noop(client, csrf_and_owner, session_factory,
                                       settings, gateway, engine):
    csrf, _ = csrf_and_owner
    make_secretary(client, csrf)
    project = _create_project(client, csrf)
    gateway.queue = [{"content": "Успешный ответ."}]
    run_id, generation = _send(client, csrf, project["id"])
    _run_worker(session_factory, settings, gateway)
    stopped = _stop(client, csrf, project["id"], run_id, generation)
    assert stopped.status_code == 200, stopped.text
    assert stopped.json()["status"] == "completed"
    assert stopped.json()["stop_requested"] is False
    with engine.begin() as conn:
        count = conn.scalar(text(
            "select count(*) from colleague_run_stop where run_id = :r"),
            {"r": uuid.UUID(run_id)})
    assert count == 0


def test_repeat_stop_writes_one_row(client, csrf_and_owner, engine):
    csrf, _ = csrf_and_owner
    make_secretary(client, csrf)
    project = _create_project(client, csrf)
    run_id, generation = _send(client, csrf, project["id"])
    first = _stop(client, csrf, project["id"], run_id, generation)
    second = _stop(client, csrf, project["id"], run_id, generation)
    assert first.status_code == second.status_code == 200
    assert first.json()["stop_requested"] is True
    assert second.json()["stop_requested"] is True
    with engine.begin() as conn:
        stops = conn.scalar(text(
            "select count(*) from colleague_run_stop where run_id = :r"),
            {"r": uuid.UUID(run_id)})
        audits = conn.scalar(text(
            "select count(*) from audit_event where action = 'secretary.turn.stop'"))
    assert stops == 1 and audits == 1


def test_stop_guards(client, csrf_and_owner, engine):
    csrf, owner = csrf_and_owner
    make_secretary(client, csrf)
    project, people = _project_with_people(client, csrf, owner, slug="guards")
    other = _create_project(client, csrf, slug="other")
    run_id, generation = _send(client, csrf, project["id"])
    other_run, _ = _send(client, csrf, other["id"])
    # A run of another project's channel is not visible through this one.
    wrong = _stop(client, csrf, project["id"], other_run, generation)
    assert wrong.status_code == 404
    # A stale generation is refused before anything is recorded.
    stale = _stop(client, csrf, project["id"], run_id, str(uuid.uuid4()))
    assert stale.status_code == 409
    assert stale.json()["reason_code"] == "stale_turn_generation"
    # The lead and a plain member are 404 like the whole channel.
    lead_csrf = _login_lead(client)
    assert _stop(client, lead_csrf, project["id"], run_id, generation).status_code == 404
    member_csrf = _login_member(client)
    assert _stop(client, member_csrf, project["id"], run_id, generation).status_code == 404
    with engine.begin() as conn:
        count = conn.scalar(text(
            "select count(*) from colleague_run_stop where run_id in (:a, :b)"),
            {"a": uuid.UUID(run_id), "b": uuid.UUID(other_run)})
    assert count == 0


def _login_lead(client):
    from test_colleague_runtime_integration import _login
    return _login(client, email="lead@example.com", password=OTHER_PASSWORD)


def _login_member(client):
    from test_colleague_runtime_integration import _login
    return _login(client, email="plain@example.com", password=OTHER_PASSWORD)


def test_new_turn_after_stop_keeps_proposals(client, csrf_and_owner, session_factory,
                                             settings, gateway):
    csrf, _ = csrf_and_owner
    make_secretary(client, csrf)
    project = _create_project(client, csrf)
    _upload(client, csrf, project["id"], "kb/src.md", "Источник", "Проверочный материал.")
    path = _path(client, csrf, project["id"])
    # Turn 1 completes and creates one knowledge proposal.
    gateway.queue = [
        {"tool_calls": [
            _tool("propose_document_change", _create_args("kb/src.md"), call_id="c1")]},
        {"content": "Предложение подготовлено."},
    ]
    run1, _ = _send(client, csrf, project["id"])
    _run_worker(session_factory, settings, gateway)
    proposals = client.get(path + "/proposals").json()["proposals"]
    assert len(proposals) == 1 and proposals[0]["status"] == "open"
    # Turn 2 is stopped before the worker picks it up.
    run2, generation2 = _send(client, csrf, project["id"], body="Dasha, ещё вопрос.")
    assert _stop(client, csrf, project["id"], run2, generation2).json()["stop_requested"] is True
    assert _execute(session_factory, settings, run2, gateway) == ("blocked", "turn_stopped")
    # Turn 3: the owner simply sends a new message and Dasha answers again.
    gateway.queue = [{"content": "Отвечаю после остановки."}]
    sent = client.post(path + "/messages", headers=headers(csrf),
                       json={"body": "Dasha, продолжим."})
    assert sent.status_code == 201, sent.text
    assert sent.json()["turns"][0]["stop_requested"] is False
    _run_worker(session_factory, settings, gateway)
    view = client.get(path).json()
    assert "Отвечаю после остановки." in [m["body"] for m in view["messages"]]
    assert view["turns"][-1]["status"] == "completed"
    proposals = client.get(path + "/proposals").json()["proposals"]
    assert len(proposals) == 1 and proposals[0]["status"] == "open"
