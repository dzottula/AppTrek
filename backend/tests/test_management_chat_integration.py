"""Exercise the actual queue, Gateway journal and project channel on PostgreSQL."""
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest
from sqlalchemy import text

from app.services import gateway as gateway_service
from test_colleague_runtime_integration import (
    _agent, _clean_database, _create_project, _login, _run_worker,
    app, client, csrf_and_owner, engine, gateway, session_factory, settings,
)
from test_dog01_colleague_lifecycle_integration import _add_member, _create_participant
from test_colleague_runtime_integration import _create_colleague, _create_config, _create_provider

pytestmark = pytest.mark.integration


def headers(csrf):
    return {"X-CSRF-Token": csrf, "Idempotency-Key": str(uuid.uuid4())}


@pytest.fixture
def project_chat(client, csrf_and_owner):
    csrf, owner = csrf_and_owner
    project = _create_project(client, csrf)
    _, _, colleague = _agent(client, csrf)
    lead = colleague["participant_id"]
    path = "/api/v1/projects/" + project["id"]
    assert _add_member(client, csrf, project_id=project["id"], participant_id=lead).status_code == 201
    result = client.put(path + "/lead", headers=headers(csrf), json={
        "previous": owner, "candidate": lead, "version": 1,
    })
    assert result.status_code == 200, result.text
    return path, path + "/management/channel", csrf, project["id"], lead


def send(client, url, csrf, *, intent="request_reply", key=None):
    return client.post(url + "/messages", headers=key or headers(csrf),
                       json={"body": "Project objective: @alice investigate the schedule.",
                             "intent": intent, "lead_version": 2})


def test_permanent_private_channel(client, project_chat, session_factory, settings, gateway):
    path, url, csrf, pid, lead = project_chat
    peer = _create_participant(client, csrf)
    assert _add_member(client, csrf, project_id=pid, participant_id=peer).status_code == 201
    with ThreadPoolExecutor(2) as pool:
        opening = list(pool.map(lambda _: client.post(url, headers=headers(csrf)).json(), range(2)))
    assert opening[0] == opening[1]
    thread = opening[0]["id"]
    assert send(client, url, csrf, intent="note").status_code == 201
    assert client.get(url).json()["turn"] is None
    h = headers(csrf)
    job = send(client, url, csrf, key=h)
    assert job.status_code == 201, job.text
    assert send(client, url, csrf, key=h).json() == job.json()
    assert send(client, url, csrf).status_code == 409
    gateway.queue = [{"content": "The project schedule needs a dependency review."}]
    _run_worker(session_factory, settings, gateway)
    view = client.get(url).json()
    assert view["id"] == thread and len(view["messages"]) == 3, view
    assert view["turn"]["status"] == "completed"
    assert view["turn"]["usage"]["prompt_tokens"] == 10
    assert len(gateway.calls) == 1 and "tools" not in gateway.calls[0]
    assert client.get(path + "/discussions").json()["discussions"] == []
    assert client.get("/api/v1/discussions/" + thread + "/messages").status_code == 404
    response = client.get("/api/v1/runs/" + view["turn"]["id"])
    assert response.status_code == 404
    assert client.get("/api/v1/model-runs/" + view["turn"]["usage"]["id"]).status_code == 404
    assert client.put(path + "/lead", headers=headers(csrf), json={
        "previous": lead, "candidate": peer, "version": 2,
    }).status_code == 200
    _login(client, email="member@example.com", password="another long password")
    successor = client.get(url).json()
    assert successor["id"] == thread and successor["messages"] == view["messages"]


def test_human_reply_and_revoked_lead(client, project_chat):
    path, url, csrf, pid, lead = project_chat
    peer = _create_participant(client, csrf)
    assert _add_member(client, csrf, project_id=pid, participant_id=peer).status_code == 201
    assert client.put(path + "/lead", headers=headers(csrf), json={
        "previous": lead, "candidate": peer, "version": 2,
    }).status_code == 200
    res = client.post(url + "/messages", headers=headers(csrf),
                      json={"body": "What is next?", "intent": "request_reply", "lead_version": 3})
    assert res.status_code == 201, res.text
    assert res.json()["turn"]["status"] == "waiting_for_lead"
    run_id = res.json()["turn"]["id"]
    peer_csrf = _login(client, email="member@example.com", password="another long password")
    reply = client.post(url + "/messages", headers=headers(peer_csrf), json={
        "body": "Review the requirements.", "intent": "reply", "lead_version": 3, "run_id": run_id,
    })
    assert reply.status_code == 201 and reply.json()["turn"]["status"] == "completed", reply.text
    thread = client.get(url).json()["id"]
    csrf = _login(client, email="owner@example.com", password="correct horse battery staple")
    assert client.put(path + "/lead", headers=headers(csrf), json={
        "previous": peer, "candidate": lead, "version": 3,
    }).status_code == 200
    assert client.get(url).json()["id"] == thread
    peer_csrf = _login(client, email="member@example.com", password="another long password")
    assert client.get(url).status_code == 404
    assert client.get("/api/v1/discussions/" + thread + "/messages").status_code == 404
    assert client.post(url + "/messages", headers=headers(peer_csrf), json={
        "body": "Late reply", "intent": "reply", "lead_version": 3, "run_id": run_id,
    }).status_code == 404


def test_context_overflow_stops_before_provider(
    client, project_chat, session_factory, settings, gateway, engine,
):
    _, url, csrf, _, _ = project_chat
    with engine.begin() as conn:
        conn.execute(text("update model_config set context_window = 512"))
    res = client.post(url + "/messages", headers=headers(csrf), json={
        "body": "Unique lengthy detail. " * 1200, "intent": "request_reply", "lead_version": 2,
    })
    assert res.status_code == 201, res.text
    _run_worker(session_factory, settings, gateway)
    assert gateway.calls == []
    assert client.get(url).json()["turn"]["reason"] in ("context_overflow", "context_limit_exceeded")


def test_recover_saved_reply_without_second_call(
    client, project_chat, session_factory, settings, gateway, engine, monkeypatch,
):
    _, url, csrf, pid, _ = project_chat
    with engine.begin() as conn:
        conn.execute(text("update model_config set cost_input_per_1k=1, cost_output_per_1k=2"))
        conn.execute(text("insert into model_budget (id, scope, scope_id, limit_amount) "
                          "values (gen_random_uuid(), 'project', :pid, 100)"), {"pid": pid})
    assert send(client, url, csrf).status_code == 201
    complete = gateway_service.complete

    def crash_after_accounting(*args, **kwargs):
        complete(*args, **kwargs)
        raise SystemExit("test interruption after committed provider result")

    with monkeypatch.context() as patch:
        patch.setattr(gateway_service, "complete", crash_after_accounting)
        with pytest.raises(SystemExit):
            _run_worker(session_factory, settings, gateway)
    before = client.get(url).json()
    assert len(before["messages"]) == 1 and before["turn"]["usage"]["completion_tokens"] == 5
    with engine.begin() as conn:
        conn.execute(text("update job set lease_expires_at = now() - interval '1 minute' "
                          "where kind = 'management_turn'"))
    from app.services import jobs
    with session_factory() as db:
        assert jobs.reconcile_expired_leases(db) == 1
    with engine.begin() as conn:
        conn.execute(text("update job set run_at = now() where kind = 'management_turn'"))
    _run_worker(session_factory, settings, gateway)
    assert len(gateway.calls) == 1
    after = client.get(url).json()
    assert len(after["messages"]) == 2 and after["turn"]["status"] == "completed"
    assert after["turn"]["usage"]["id"] == before["turn"]["usage"]["id"]
    from decimal import Decimal
    with engine.connect() as conn:
        assert conn.scalar(text("select spent_amount from model_budget")) == Decimal("0.020")
        assert conn.scalar(text("select count(*) from model_run")) == 1


def test_stop_during_delivery_and_resume_saved_reply(
    client, project_chat, session_factory, settings, gateway,
):
    _, url, csrf, _, _ = project_chat
    posted = send(client, url, csrf)
    assert posted.status_code == 201, posted.text
    turn = url + "/turns/" + posted.json()["turn"]["id"]
    control = {"generation": posted.json()["turn"]["generation"]}

    def stop(_):
        assert client.post(turn + "/stop", headers=headers(csrf), json=control).json()["reason"] == "turn_stopped"

    gateway.after_call = stop
    _run_worker(session_factory, settings, gateway)
    view = client.get(url).json()
    assert len(view["messages"]) == 1 and view["turn"]["can_resume"]
    assert client.post(turn + "/resume", headers=headers(csrf), json=control).status_code == 200
    assert client.post(turn + "/stop", headers=headers(csrf), json=control).status_code == 409
    _run_worker(session_factory, settings, gateway)
    assert len(gateway.calls) == 1
    assert client.get(url).json()["turn"]["status"] == "completed"


def test_recover_unknown_delivery_without_resending(
    client, project_chat, session_factory, settings, gateway, engine, monkeypatch,
):
    _, url, csrf, _, _ = project_chat
    assert send(client, url, csrf).status_code == 201

    def no_journal(*args, **kwargs):
        raise SystemExit("provider outcome unknown")

    with monkeypatch.context() as patch:
        patch.setattr(gateway_service, "_record_run", no_journal)
        with pytest.raises(SystemExit):
            _run_worker(session_factory, settings, gateway)
    with engine.begin() as conn:
        conn.execute(text("update job set lease_expires_at = now() - interval '1 minute' "
                          "where kind = 'management_turn'"))
    from app.services import jobs
    with session_factory() as db:
        assert jobs.reconcile_expired_leases(db) == 1
    with engine.begin() as conn:
        conn.execute(text("update job set run_at = now() where kind = 'management_turn'"))
    _run_worker(session_factory, settings, gateway)
    assert len(gateway.calls) == 1
    turn = client.get(url).json()["turn"]
    assert turn["reason"] == "delivery_unknown" and not turn["can_resume"]


def _plan_envelope(consultation_id, step, kind, payload):
    import json
    return json.dumps({"schema_version": 1, "kind": kind,
                       "input_ref": f"mgt:{consultation_id}:{step}",
                       "payload": payload, "source_refs": []})


def _draft_payload():
    return {"strategy": "Build the smallest usable increment.", "reason": "Reduce delivery risk.",
            "stages": [{"ref": "stage-1", "order": 1, "goal": "Implement the first increment.",
                        "outcomes": ["A working increment"], "exit_criteria": ["Core checks pass"],
                        "detail": "detailed"}], "edges": [],
            "consultation_goal": "Check feasibility and risks.", "rationale": "The scope is bounded."}


def _plan_project(client, csrf, owner, shared_roles=False):
    project = _create_project(client, csrf)
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])
    manager = _create_colleague(client, csrf, config["id"], handle="manager")
    advisor = manager if shared_roles else _create_colleague(client, csrf, config["id"], handle="advisor")
    manager_id, advisor_id = manager["participant_id"], advisor["participant_id"]
    path = "/api/v1/projects/" + project["id"]
    assert _add_member(client, csrf, project_id=project["id"], participant_id=manager_id).status_code == 201
    if not shared_roles:
        assert _add_member(client, csrf, project_id=project["id"], participant_id=advisor_id).status_code == 201
    result = client.put(path + "/lead", headers=headers(csrf), json={
        "previous": owner, "candidate": manager_id, "version": 1,
    })
    assert result.status_code == 200, result.text
    state = client.get(path + "/management/state").json()
    result = client.put(path + "/management/settings", headers=headers(csrf), json={
        "advisor_id": advisor_id, "advisor_version": state["advisor_version"],
        "lead_version": state["lead_version"], "policy_version": state["policy_version"],
        "mode": state["mode"],
    })
    assert result.status_code == 200, result.text
    return project["id"], path + "/management/channel", state["lead_version"]


@pytest.mark.parametrize(("clarify", "shared_roles"), [(False, False), (True, False), (True, True)])
def test_plan_proposal_runs_real_gateway_consultation_protocol(
    client, csrf_and_owner, session_factory, settings, gateway, engine, clarify, shared_roles,
):
    csrf, owner = csrf_and_owner
    pid, channel, lead_version = _plan_project(client, csrf, owner, shared_roles=shared_roles)
    start = client.post(channel + "/plan-proposals", headers=headers(csrf), json={
        "request": "Plan the first project increment.", "lead_version": lead_version,
    })
    assert start.status_code == 202, start.text
    consultation_id = start.json()["id"]
    draft = _draft_payload()
    opinion = {"summary": "The proposal is feasible.", "findings": []}
    responses = [
        _plan_envelope(consultation_id, "draft", "draft", draft),
        _plan_envelope(consultation_id, "opinion", "opinion", opinion),
    ]
    if clarify:
        opinion = {"summary": "One operational detail is missing.", "findings": [
            {"ref": "finding-1", "subject": "Verification", "risk": "medium",
             "argument": "The completion evidence is unclear.",
             "recommendation": "Specify the verification evidence."},
        ]}
        responses[1] = _plan_envelope(consultation_id, "opinion", "opinion", opinion)
        responses.append(_plan_envelope(consultation_id, "decide", "clarify", {
            "questions": [{"ref": "question-1", "question": "What evidence should confirm completion?"}],
        }))
        responses.append(_plan_envelope(consultation_id, "reply", "reply", {
            "answers": [{"ref": "question-1", "answer": "Run the integration suite and record the result."}],
        }))
    final = {"plan": draft, "reason": "The advisor's point is addressed.",
             "dispositions": ([{"finding_ref": "finding-1", "verdict": "accept",
                                "rationale": "Added the required integration evidence."}] if clarify else []),
             "rationale": "The final proposal covers the consulted scope."}
    responses.append(_plan_envelope(consultation_id, "final" if clarify else "decide", "final", final))
    gateway.queue = [{"content": item} for item in responses]
    _run_worker(session_factory, settings, gateway)
    state = client.get(channel + "/plan-proposals/latest").json()
    assert state["id"] == consultation_id and state["state"] == "proposed", state
    assert state["proposal"]["kind"] == "final"
    assert len(gateway.calls) == (5 if clarify else 3)
    assert all("tools" not in call for call in gateway.calls)
    with engine.connect() as conn:
        assert conn.scalar(text("select count(*) from management_consultation")) == 1
        assert conn.scalar(text("select count(*) from model_run")) == (5 if clarify else 3)
        assert conn.scalar(text("select count(*) from task")) == 0


def test_malformed_plan_response_is_blocked_without_publishing_a_proposal(
    client, csrf_and_owner, session_factory, settings, gateway,
):
    csrf, owner = csrf_and_owner
    pid, channel, lead_version = _plan_project(client, csrf, owner)
    started = client.post(channel + "/plan-proposals", headers=headers(csrf), json={
        "request": "Prepare a plan.", "lead_version": lead_version,
    })
    assert started.status_code == 202, started.text
    gateway.queue = [{"content": "not JSON"}]
    _run_worker(session_factory, settings, gateway)
    state = client.get(channel + "/plan-proposals/latest").json()
    assert state["state"] == "blocked" and state["proposal"] is None
    assert state["error"] == "invalid_management_json"


@pytest.mark.parametrize("expire", [False, True])
def test_human_advisor_receives_limited_input_and_replies_as_self(
    client, csrf_and_owner, session_factory, settings, gateway, engine, expire,
):
    csrf, owner = csrf_and_owner
    project = _create_project(client, csrf)
    advisor_id = _create_participant(client, csrf)
    assert _add_member(client, csrf, project_id=project["id"], participant_id=advisor_id).status_code == 201
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])
    manager = _create_colleague(client, csrf, config["id"], handle="manager")
    manager_id = manager["participant_id"]
    path = "/api/v1/projects/" + project["id"]
    assert _add_member(client, csrf, project_id=project["id"], participant_id=manager_id).status_code == 201
    assert client.put(path + "/lead", headers=headers(csrf), json={
        "previous": owner, "candidate": manager_id, "version": 1,
    }).status_code == 200
    state = client.get(path + "/management/state").json()
    configured = client.put(path + "/management/settings", headers=headers(csrf), json={
        "advisor_id": advisor_id, "advisor_version": state["advisor_version"],
        "lead_version": state["lead_version"], "policy_version": state["policy_version"],
        "mode": state["mode"],
    })
    assert configured.status_code == 200, configured.text
    channel = path + "/management/channel"
    started = client.post(channel + "/plan-proposals", headers=headers(csrf), json={
        "request": "Review the first increment.", "lead_version": state["lead_version"],
    })
    assert started.status_code == 202, started.text
    consultation_id = started.json()["id"]
    gateway.queue = [{"content": _plan_envelope(consultation_id, "draft", "draft", _draft_payload())}]
    _run_worker(session_factory, settings, gateway)
    advisor_csrf = _login(client, email="member@example.com", password="another long password")
    assert client.get(channel).status_code == 404
    incoming = client.get(channel + "/consultation-input")
    assert incoming.status_code == 200, incoming.text
    assert incoming.json()["step"] == "opinion"
    if expire:
        from datetime import timedelta
        from app.services.auth import utcnow
        from app.worker import run_once

        assert client.get(channel + f"/consultations/{consultation_id}").status_code == 404
        run_once(session_factory, settings=settings, worker_id="timeout-test",
                 now=utcnow() + timedelta(minutes=settings.management_advisor_wait_minutes + 1))
        assert client.get(channel + "/consultation-input").status_code == 404
        _login(client, email="owner@example.com", password="correct horse battery staple")
        expired = client.get(channel + f"/consultations/{consultation_id}").json()
        assert expired["state"] == "blocked" and expired["error"] == "advisor_timeout"
        assert expired["proposal"] is None and len(gateway.calls) == 1
        return
    opinion = _plan_envelope(consultation_id, "opinion", "opinion", {
        "summary": "The scope is feasible.", "findings": [],
    })
    answer = client.post(channel + f"/plan-proposals/{consultation_id}/responses",
                         headers=headers(advisor_csrf), json={"response": opinion})
    assert answer.status_code == 202, answer.text
    final = {"plan": _draft_payload(), "reason": "The review found no blocking issue.",
             "dispositions": [], "rationale": "The consulted plan is ready as a proposal."}
    gateway.queue = [{"content": _plan_envelope(consultation_id, "decide", "final", final)}]
    _run_worker(session_factory, settings, gateway)
    _login(client, email="owner@example.com", password="correct horse battery staple")
    result = client.get(channel + "/plan-proposals/latest").json()
    assert result["state"] == "proposed"
    assert len(gateway.calls) == 2
    with engine.connect() as conn:
        assert conn.scalar(text("select count(*) from message where author_participant_id=:advisor"),
                           {"advisor": advisor_id}) == 1
        assert conn.scalar(text("select count(*) from task")) == 0


def test_saved_consultation_answer_advances_without_a_second_gateway_call(
    client, csrf_and_owner, session_factory, settings, gateway, engine, monkeypatch,
):
    csrf, owner = csrf_and_owner
    pid, channel, lead_version = _plan_project(client, csrf, owner)
    started = client.post(channel + "/plan-proposals", headers=headers(csrf), json={
        "request": "Prepare a plan with a recoverable consultation.", "lead_version": lead_version,
    })
    assert started.status_code == 202, started.text
    consultation_id = started.json()["id"]
    draft = _draft_payload()
    opinion = {"summary": "The scope is feasible.", "findings": []}
    final = {"plan": draft, "reason": "Reviewed.", "dispositions": [], "rationale": "Ready as a proposal."}
    gateway.queue = [
        {"content": _plan_envelope(consultation_id, "draft", "draft", draft)},
        {"content": _plan_envelope(consultation_id, "opinion", "opinion", opinion)},
        {"content": _plan_envelope(consultation_id, "decide", "final", final)},
    ]
    complete = gateway_service.complete

    def crash_after_journal(*args, **kwargs):
        complete(*args, **kwargs)
        raise SystemExit("interrupt after Gateway journal commit")

    with monkeypatch.context() as patch:
        patch.setattr(gateway_service, "complete", crash_after_journal)
        with pytest.raises(SystemExit):
            _run_worker(session_factory, settings, gateway)
    with engine.begin() as conn:
        conn.execute(text("update job set lease_expires_at = now() - interval '1 minute' "
                          "where kind = 'management_turn'"))
    from app.services import jobs
    with session_factory() as db:
        assert jobs.reconcile_expired_leases(db) == 1
    with engine.begin() as conn:
        conn.execute(text("update job set run_at = now() where kind = 'management_turn'"))
    _run_worker(session_factory, settings, gateway)
    result = client.get(channel + "/plan-proposals/latest").json()
    assert result["state"] == "proposed"
    assert len(gateway.calls) == 3
    with engine.connect() as conn:
        assert conn.scalar(text("select count(*) from model_run")) == 3
        assert conn.scalar(text("select count(*) from management_consultation")) == 1


def _complete_plan_proposal(client, channel, csrf, lead_version, session_factory, settings, gateway,
                            draft=None, base=None):
    draft = draft or _draft_payload()
    body = {"request": "Prepare the proposed project plan and consult the advisor.",
            "lead_version": lead_version}
    if base:
        body.update(base_revision_id=base["active"]["id"], progress_version=base["progress_version"])
    response = client.post(channel + "/plan-proposals", headers=headers(csrf), json=body)
    assert response.status_code == 202, response.text
    consultation_id = response.json()["id"]
    final = {"plan": draft, "reason": "Reviewed", "dispositions": [], "rationale": "Ready for review."}
    gateway.queue = [
        {"content": _plan_envelope(consultation_id, "draft", "draft", draft)},
        {"content": _plan_envelope(consultation_id, "opinion", "opinion", {"summary": "Feasible", "findings": []})},
        {"content": _plan_envelope(consultation_id, "decide", "final", final)},
    ]
    _run_worker(session_factory, settings, gateway)
    response = client.get(channel + "/plans")
    assert response.status_code == 200, response.text
    return response.json()


def test_plan_version_decision_race_and_revision_history(
    client, csrf_and_owner, session_factory, settings, gateway,
):
    csrf, owner = csrf_and_owner
    _, channel, lead_version = _plan_project(client, csrf, owner)
    initial = _complete_plan_proposal(client, channel, csrf, lead_version, session_factory, settings, gateway)
    candidate = initial["history"][0]
    assert initial["active"] is None and candidate["status"] == "proposed"
    route = channel + f"/plans/{candidate['id']}/decisions"
    command = {"decision": "approve", "digest": candidate["digest"], "progress_version": 0, "reason": "Reviewed"}
    bad = client.post(route, headers=headers(csrf), json={**command, "digest": "0" * 64})
    assert bad.status_code == 409
    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(lambda _: client.post(route, headers=headers(csrf), json=command), range(2)))
    assert sorted(result.status_code for result in results) == [200, 409]
    active = client.get(channel + "/plans").json()
    assert active["active"]["id"] == candidate["id"]
    stage = active["active"]["content"]["stages"][0]
    draft = _draft_payload()
    draft["stages"][0]["stage_id"] = stage["stage_id"]
    draft["strategy"] = "Build the same increment with a shorter feedback loop."
    revised = _complete_plan_proposal(client, channel, csrf, lead_version, session_factory, settings, gateway,
                                      draft=draft, base=active)
    revision = revised["history"][0]
    assert revised["active"]["id"] == candidate["id"]
    assert revision["content"]["stages"][0]["stage_id"] == stage["stage_id"]
    refused = client.post(channel + f"/plans/{revision['id']}/decisions", headers=headers(csrf), json={
        "decision": "request_changes", "digest": revision["digest"],
        "progress_version": revised["progress_version"], "reason": "Recheck the measurement.",
    })
    assert refused.status_code == 200, refused.text
    assert refused.json()["history"][0]["status"] == "request_changes"
    assert refused.json()["active"]["id"] == candidate["id"]


def test_plan_stage_progress_requires_current_project_evidence(
    client, csrf_and_owner, session_factory, settings, gateway,
):
    from app.models.task import Task
    from app.models.work import Evidence

    csrf, owner = csrf_and_owner
    pid, channel, lead_version = _plan_project(client, csrf, owner)
    initial = _complete_plan_proposal(client, channel, csrf, lead_version, session_factory, settings, gateway)
    candidate = initial["history"][0]
    approved = client.post(channel + f"/plans/{candidate['id']}/decisions", headers=headers(csrf), json={
        "decision": "approve", "digest": candidate["digest"], "progress_version": 0, "reason": "Reviewed",
    })
    assert approved.status_code == 200, approved.text
    progress = approved.json()
    route = channel + f"/plans/{candidate['id']}/advance"
    payload = {"stage_id": progress["current_stage_id"], "digest": candidate["digest"],
               "reason": "Verify stage completion", "progress_version": progress["progress_version"], "evidence": {}}
    response = client.post(route, headers=headers(csrf), json=payload)
    assert response.status_code == 409 and response.json()["reason_code"] == "plan_stage_evidence_required"
    criterion = candidate["content"]["stages"][0]["exit_criteria"][0]
    payload["evidence"] = {criterion: str(uuid.uuid4())}
    response = client.post(route, headers=headers(csrf), json=payload)
    assert response.status_code == 409 and response.json()["reason_code"] == "plan_stage_evidence_invalid"
    with session_factory() as db:
        work = Task(project_id=uuid.UUID(pid), number=1, title="Run core checks",
                    state="done", created_by=uuid.UUID(owner))
        db.add(work)
        db.flush()
        evidence = Evidence(task_id=work.id, criterion=criterion, status="passed",
                            source_kind="manual", kind="report", uri_or_text="Integration report",
                            created_by=uuid.UUID(owner))
        db.add(evidence)
        db.commit()
        payload["evidence"] = {criterion: str(evidence.id)}
    key = headers(csrf)
    response = client.post(route, headers=key, json=payload)
    assert response.status_code == 200, response.text
    completed = response.json()
    assert completed["current_stage_id"] is None
    assert completed["progress_version"] == progress["progress_version"] + 1
    assert completed["completed"][progress["current_stage_id"]] == payload["evidence"]
    assert completed["active"]["digest"] == candidate["digest"]
    assert client.post(route, headers=key, json=payload).json() == completed
    assert client.post(route, headers=headers(csrf), json=payload).status_code == 409


def test_plan_policy_uses_project_ceiling_risk_and_configured_matrix(
    client, csrf_and_owner, session_factory,
):
    from app.models.participant import Participant
    from app.models.project import Project
    from app.models.project_policy import ProjectPolicy
    from app.services.plan_versions import gate

    csrf, owner = csrf_and_owner
    pid, _, _ = _plan_project(client, csrf, owner)
    with session_factory() as db:
        project = db.get(Project, uuid.UUID(pid))
        lead = db.get(Participant, project.lead_id)
        holder = db.get(Participant, uuid.UUID(owner))
        for version, mode in enumerate(("a0", "a1", "a2", "a3"), start=2):
            db.add(ProjectPolicy(project_id=project.id, version=version, created_by=holder.id,
                                 rules={"management_autonomy": "a3", "max_autonomy": mode,
                                        "medium": {mode: "deny"}}))
            db.flush()
            for action, minimum in (("activate", "a3"), ("advance", "a2")):
                low = "deny" if mode == "a0" else "allow" if mode >= minimum else "ask"
                assert gate(db, project, lead, action, "low", owner=False).decision == low
                assert gate(db, project, holder, action, "low", owner=True).decision == "allow"
                assert gate(db, project, lead, action, "medium", owner=False).decision == "deny"
                assert gate(db, project, holder, action, "medium", owner=True).decision == "deny"
                for risk in ("high", "critical"):
                    assert gate(db, project, lead, action, risk, owner=False).decision == (
                        "deny" if mode == "a0" else "ask"
                    )
                    assert gate(db, project, holder, action, risk, owner=True).decision == "allow"


def _activate_batch_test_plan(client, csrf, owner, session_factory, settings, gateway):
    pid, channel, lead_version = _plan_project(client, csrf, owner)
    draft = _draft_payload()
    draft["stages"].append({"ref": "stage-2", "order": 2, "goal": "Publish documentation",
                            "outcomes": ["Usage guide"], "exit_criteria": ["Guide checked"], "detail": "detailed"})
    draft["edges"] = [{"from": "stage-1", "to": "stage-2"}]
    state = _complete_plan_proposal(client, channel, csrf, lead_version, session_factory, settings, gateway, draft=draft)
    candidate = state["history"][0]
    response = client.post(channel + f"/plans/{candidate['id']}/decisions", headers=headers(csrf), json={
        "decision": "approve", "digest": candidate["digest"], "progress_version": 0, "reason": "Reviewed",
    })
    assert response.status_code == 200, response.text
    return pid, channel, response.json()


def _batch_item(stage, ref, title, *, deps=None):
    return {"ref": ref, "work_ref": ref, "stage_ref": stage, "op": "create", "task_ref": None,
            "title": title, "requirements": ["Describe the deliverable and its expected behavior."],
            "expected_results": [title + " is ready for inspection."],
            "criteria": [{"key": "inspect", "title": "Deliverable matches the requirements",
                          "required": True, "evidence_kind": "test"}],
            "depends_on": deps or [], "risk": "low", "complexity": 1, "formality": "l1"}


def _batch_proposal(client, csrf, channel, plan, items, session_factory, settings, gateway, *, directions=None):
    response = client.post(channel + "/task-batches", headers=headers(csrf), json={
        "revision_id": plan["active"]["id"], "progress_version": plan["progress_version"],
        "reason": "Detail this approved window",
    })
    assert response.status_code == 202, response.text
    batch_id = response.json()["id"]
    payload = {"plan_ref": plan["active"]["id"], "items": items, "reason": "All work is already covered" if not items else None}
    if directions is not None:
        payload["directions"] = directions
    gateway.queue = [{"content": _plan_envelope(batch_id, "unused", "task_batch", payload)
                                      .replace(f"mgt:{batch_id}:unused", f"batch:{batch_id}")}]
    _run_worker(session_factory, settings, gateway)
    response = client.get(channel + "/task-batches/latest")
    assert response.status_code == 200, response.text
    return response.json()


def _apply_batch(client, csrf, channel, batch, **overrides):
    options = {"digest": batch["digest"], "decision": "approve", "reason": "Review complete", **overrides}
    return client.post(channel + f"/task-batches/{batch['id']}/decision", headers=headers(csrf), json=options)


def test_batch_gateway_creates_requirements_without_assignment_and_gates_dependencies(
    client, csrf_and_owner, session_factory, settings, gateway, engine,
):
    from app.models.participant import Participant
    from app.models.task import Task
    from app.policy.engine import evaluate

    csrf, owner = csrf_and_owner
    pid, channel, plan = _activate_batch_test_plan(client, csrf, owner, session_factory, settings, gateway)
    first, following = [value["stage_id"] for value in plan["active"]["content"]["stages"]]
    items = [_batch_item(first, "contract", "Validate request contract"),
             _batch_item(first, "bench", "Measure storage latency"),
             _batch_item(following, "guide", "Write operator guide", deps=["contract"])]
    batch = _batch_proposal(client, csrf, channel, plan, items, session_factory, settings, gateway)
    assert batch["state"] == "proposed", batch
    assert batch["proposal"]["conflicts"] == {}
    with engine.connect() as conn:
        assert conn.scalar(text("select count(*) from task")) == 0
    applied = _apply_batch(client, csrf, channel, batch)
    assert applied.status_code == 200, applied.text
    result = applied.json()
    assert result["state"] == "applied" and result["result"]["created"] == 3
    assert _apply_batch(client, csrf, channel, batch).status_code == 409
    refs = {item["ref"]: uuid.UUID(item["task_id"]) for item in result["result"]["items"]}
    with engine.connect() as conn:
        assert conn.scalar(text("select count(*) from task where state='idea' and assignee_participant_id is null")) == 3
        assert conn.scalar(text("select count(*) from assignment")) == 0
        assert conn.scalar(text("select count(*) from run")) == 0
        assert conn.scalar(text("select count(*) from spec_revision where criteria->0->>'key' = 'inspect'")) == 3
        assert conn.scalar(text("select count(*) from task_dependency")) == 1
        assert conn.scalar(text("select count(*) from management_stage_task")) == 3
    with session_factory() as db:
        actor = db.get(Participant, uuid.UUID(owner))
        dependent = db.get(Task, refs["guide"])
        predecessor = db.get(Task, refs["contract"])
        independent = db.get(Task, refs["bench"])
        scope = {"action": "start", "participant": actor, "project_id": uuid.UUID(pid)}
        assert evaluate(db, **scope, task=independent).decision == "allow"
        assert evaluate(db, **scope, task=dependent).reason_code == "task_dependencies_open"
        predecessor.state = "done"
        db.flush()
        assert evaluate(db, **scope, task=dependent).decision == "allow"
        from app.services.auth import utcnow
        predecessor.archived_at = utcnow()
        db.flush()
        assert evaluate(db, **scope, task=dependent).reason_code == "task_dependencies_open"


def test_batch_applies_approved_structure_once(
    client, csrf_and_owner, session_factory, settings, gateway,
):
    csrf, owner = csrf_and_owner
    pid, channel, plan = _activate_batch_test_plan(client, csrf, owner, session_factory, settings, gateway)
    stage = plan["active"]["content"]["stages"][0]["stage_id"]
    items = [
        dict(_batch_item(stage, "root", "Write a project inventory"), direction_ref="track"),
        dict(_batch_item(stage, "child", "Analyze frame latency", deps=["root"]), parent_ref="root"),
        dict(_batch_item(stage, "continuation", "Publish operator reference"), continuation_of="child"),
    ]
    batch = _batch_proposal(
        client, csrf, channel, plan, items, session_factory, settings, gateway,
        directions=[{"ref": "track", "code": "PERF", "name": "Performance"}],
    )
    assert batch["state"] == "proposed", batch
    route = f"/api/v1/projects/{pid}/task-structure"
    assert client.get(route).json()["directions"] == []
    result = _apply_batch(client, csrf, channel, batch)
    assert result.status_code == 200, result.text
    assert _apply_batch(client, csrf, channel, batch).status_code == 409
    refs = {item["ref"]: item["task_id"] for item in result.json()["result"]["items"]}
    snapshot = client.get(route).json()
    direction, = snapshot["directions"]
    assert direction["code"] == "PERF" and direction["total"] == 2
    cards = {item["id"]: item for item in snapshot["tasks"]}
    assert cards[refs["child"]]["parent_task_id"] == refs["root"]
    assert cards[refs["child"]]["direction_id"] == direction["id"]
    assert cards[refs["child"]]["blocked"]
    assert cards[refs["child"]]["links"] == [
        {"kind": "continuation", "task_id": refs["continuation"], "incoming": False},
    ]
    assert cards[refs["child"]]["stages"][0]["id"] == stage


def test_batch_duplicate_requires_new_hash_and_existing_done_task_is_preserved(
    client, csrf_and_owner, session_factory, settings, gateway, engine,
):
    from app.models.task import Task

    csrf, owner = csrf_and_owner
    pid, channel, plan = _activate_batch_test_plan(client, csrf, owner, session_factory, settings, gateway)
    stage = plan["current_stage_id"]
    with session_factory() as db:
        existing = Task(project_id=uuid.UUID(pid), number=1, title="Validate request contract",
                        state="done", created_by=uuid.UUID(owner))
        db.add(existing)
        db.commit()
        existing_id = str(existing.id)
    items = [_batch_item(stage, "contract", "Validate request contract")]
    batch = _batch_proposal(client, csrf, channel, plan, items, session_factory, settings, gateway)
    assert batch["proposal"]["conflicts"]["contract"]["task_matches"] == [existing_id]
    assert _apply_batch(client, csrf, channel, batch).json()["reason_code"] == "batch_conflicts_unresolved"
    resolved = client.post(channel + f"/task-batches/{batch['id']}/resolve", headers=headers(csrf), json={
        "digest": batch["digest"], "resolutions": {"contract": existing_id},
    })
    assert resolved.status_code == 200, resolved.text
    assert resolved.json()["digest"] != batch["digest"]
    assert _apply_batch(client, csrf, channel, batch).status_code == 409
    applied = _apply_batch(client, csrf, channel, resolved.json())
    assert applied.status_code == 200 and applied.json()["result"]["created"] == 0, applied.text
    with engine.connect() as conn:
        assert conn.scalar(text("select count(*) from task where state='done' and version=1")) == 1
        assert conn.scalar(text("select count(*) from spec_revision")) == 0
    revision = _complete_plan_proposal(
        client, channel, csrf, 2, session_factory, settings, gateway,
        draft=plan["active"]["content"], base=plan,
    )
    candidate = revision["history"][0]
    changed = client.post(channel + f"/plans/{candidate['id']}/decisions", headers=headers(csrf), json={
        "decision": "approve", "digest": candidate["digest"],
        "progress_version": revision["progress_version"], "reason": "Retain the completed work",
    })
    assert changed.status_code == 200, changed.text
    assert changed.json()["stage_work"][0]["task_id"] == existing_id
    assert changed.json()["stage_work"][0]["state"] == "done"
    with engine.connect() as conn:
        assert conn.scalar(text("select count(*) from management_stage_task")) == 2
        assert conn.scalar(text("select count(*) from task where state='done' and version=1")) == 1


def test_batch_atomic_rollback_and_stale_inventory(
    client, csrf_and_owner, session_factory, settings, gateway, engine, monkeypatch,
):
    from app.core.errors import DomainError
    from app.models.task import Task
    from app.services import tasks

    csrf, owner = csrf_and_owner
    pid, channel, plan = _activate_batch_test_plan(client, csrf, owner, session_factory, settings, gateway)
    items = [_batch_item(plan["current_stage_id"], "one", "Validate HTTP contract"),
             _batch_item(plan["current_stage_id"], "two", "Measure storage latency")]
    batch = _batch_proposal(client, csrf, channel, plan, items, session_factory, settings, gateway)
    original = tasks.create_spec_revision
    calls = []

    def interrupted(*args, **kwargs):
        calls.append(kwargs["task_id"])
        if len(calls) == 2:
            raise DomainError(status_code=409, reason_code="synthetic_interruption", message="aborted test batch")
        return original(*args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(tasks, "create_spec_revision", interrupted)
        response = _apply_batch(client, csrf, channel, batch)
    assert response.status_code == 409 and len(calls) == 2, response.text
    with engine.connect() as conn:
        assert conn.scalar(text("select count(*) from task")) == 0
        assert conn.scalar(text("select count(*) from spec_revision")) == 0
    with session_factory() as db:
        db.add(Task(project_id=uuid.UUID(pid), number=1, title="Validate HTTP contract",
                    state="idea", created_by=uuid.UUID(owner)))
        db.commit()
    response = _apply_batch(client, csrf, channel, batch)
    assert response.status_code == 409 and response.json()["reason_code"] == "stale_batch_inventory"
    with engine.connect() as conn:
        assert conn.scalar(text("select count(*) from task")) == 1


def test_empty_batch_and_dependency_cycle(
    client, csrf_and_owner, session_factory, settings, gateway,
):
    csrf, owner = csrf_and_owner
    _, channel, plan = _activate_batch_test_plan(client, csrf, owner, session_factory, settings, gateway)
    stage = plan["current_stage_id"]
    invalid = _batch_proposal(client, csrf, channel, plan,
                              [_batch_item(stage, "one", "Check API syntax", deps=["two"]),
                               _batch_item(stage, "two", "Record timing metric", deps=["one"])],
                              session_factory, settings, gateway)
    assert invalid["state"] == "blocked" and invalid["error"] == "batch_dependency_cycle", invalid
    next_stage = plan["active"]["content"]["stages"][1]["stage_id"]
    reversed_stages = _batch_proposal(client, csrf, channel, plan,
                                      [_batch_item(stage, "one", "Check API syntax", deps=["two"]),
                                       _batch_item(next_stage, "two", "Record timing metric")],
                                      session_factory, settings, gateway)
    assert reversed_stages["state"] == "blocked"
    assert reversed_stages["error"] == "batch_dependency_later_stage"
    batch = _batch_proposal(client, csrf, channel, plan, [], session_factory, settings, gateway)
    assert batch["state"] == "proposed", batch
    applied = _apply_batch(client, csrf, channel, batch)
    assert applied.status_code == 200 and applied.json()["result"]["created"] == 0, applied.text


def test_batch_a2_can_apply_low_risk_work_after_explicit_owner_request(
    client, csrf_and_owner, session_factory, settings, gateway,
):
    csrf, owner = csrf_and_owner
    pid, channel, plan = _activate_batch_test_plan(client, csrf, owner, session_factory, settings, gateway)
    management = f"/api/v1/projects/{pid}/management"
    state = client.get(management + "/state").json()
    response = client.put(management + "/settings", headers=headers(csrf), json={
        "advisor_id": state["advisor_id"], "lead_version": state["lead_version"],
        "advisor_version": state["advisor_version"], "policy_version": state["policy_version"], "mode": "a2",
    })
    assert response.status_code == 200, response.text
    result = _batch_proposal(client, csrf, channel, plan,
                             [_batch_item(plan["current_stage_id"], "one", "Write rollback instructions")],
                             session_factory, settings, gateway)
    assert result["state"] == "applied", result
    assert result["result"]["actor_id"] == state["lead_id"]
    assert result["result"]["decision"]["autonomy"] == "a2"


def test_mgt_end_to_end_restarts_after_advisor_journal_and_rejects_old_window_batch(
    client, csrf_and_owner, session_factory, settings, gateway, engine, monkeypatch,
):
    from decimal import Decimal
    from app.services import jobs

    csrf, owner = csrf_and_owner
    pid, channel, lead_version = _plan_project(client, csrf, owner)
    with engine.begin() as conn:
        conn.execute(text("update model_config set cost_input_per_1k=1, cost_output_per_1k=2"))
        conn.execute(text("insert into model_budget (id, scope, scope_id, limit_amount) "
                          "values (gen_random_uuid(), 'project', :pid, 100)"), {"pid": pid})
    question = {"body": "What work should we prioritise?", "intent": "request_reply", "lead_version": lead_version}
    gateway.queue = [{"content": "Start with a bounded first increment."}]
    assert client.post(channel + "/messages", headers=headers(csrf), json=question).status_code == 201
    _run_worker(session_factory, settings, gateway)
    chat = client.get(channel).json()
    assert len(chat["messages"]) == 2 and chat["turn"]["status"] == "completed"
    same_key = headers(csrf)
    request = {"request": "Draft the first increment.", "lead_version": lead_version}
    started = client.post(channel + "/plan-proposals", headers=same_key, json=request)
    assert started.status_code == 202, started.text
    assert client.post(channel + "/plan-proposals", headers=same_key, json=request).json() == started.json()
    consultation_id = started.json()["id"]
    draft = _draft_payload()
    final = {"plan": draft, "reason": "Reviewed", "dispositions": [], "rationale": "Ready for review."}
    gateway.queue = [
        {"content": _plan_envelope(consultation_id, "draft", "draft", draft)},
        {"content": _plan_envelope(consultation_id, "opinion", "opinion", {"summary": "Feasible", "findings": []})},
        {"content": _plan_envelope(consultation_id, "decide", "final", final)},
    ]
    complete = gateway_service.complete
    stopped = {}

    def stop_after_advisor_journal(*args, **kwargs):
        result = complete(*args, **kwargs)
        if len(gateway.calls) == 3:
            latest = client.get(channel).json()["turn"]
            path = channel + f"/turns/{latest['id']}"
            command = {"generation": latest["generation"]}
            pause = client.post(path + "/stop", headers=headers(csrf), json=command)
            assert pause.status_code == 200 and pause.json()["can_resume"], pause.text
            stopped.update(path=path, command=command, usage_id=latest["usage"]["id"])
            raise SystemExit("worker restart after advisor journal")
        return result

    with monkeypatch.context() as patch:
        patch.setattr(gateway_service, "complete", stop_after_advisor_journal)
        with pytest.raises(SystemExit):
            _run_worker(session_factory, settings, gateway)
    paused = client.get(channel + f"/consultations/{consultation_id}").json()
    assert paused["state"] == "awaiting_opinion" and paused["opinion"] is None
    assert paused["steps"][-1]["usage"]["id"] == stopped["usage_id"]
    assert client.get(channel + "/plans").json()["active"] is None
    assert client.post(stopped["path"] + "/resume", headers=headers(csrf), json=stopped["command"]).status_code == 200
    # The former job can reappear with an expired lease. Its generation no longer owns the run.
    with engine.begin() as conn:
        conn.execute(text("update job set lease_expires_at = now() - interval '1 minute' "
                          "where kind = 'management_turn' and status = 'running'"))
    with session_factory() as db:
        assert jobs.reconcile_expired_leases(db) == 1
    with engine.begin() as conn:
        conn.execute(text("update job set run_at = now() where kind = 'management_turn' and status = 'pending'"))
    _run_worker(session_factory, settings, gateway)
    proposal = client.get(channel + f"/consultations/{consultation_id}").json()
    assert proposal["state"] == "proposed", proposal
    assert [step["step"] for step in proposal["steps"]] == ["draft", "opinion", "decide"]
    assert proposal["steps"][1]["usage"]["id"] == stopped["usage_id"]
    assert proposal["steps"][0]["actor_id"] != proposal["steps"][1]["actor_id"]
    assert len(gateway.calls) == 4
    with engine.connect() as conn:
        assert conn.scalar(text("select spent_amount from model_budget")) == Decimal("0.080")
        assert conn.scalar(text("select count(*) from model_run")) == 4
    assert client.post(channel + "/messages", headers=headers(csrf), json={
        "body": "Approve the plan", "intent": "note", "lead_version": lead_version,
    }).status_code == 201
    state = client.get(channel + "/plans").json()
    assert state["active"] is None
    version = state["history"][0]
    approved = client.post(channel + f"/plans/{version['id']}/decisions", headers=headers(csrf), json={
        "decision": "approve", "digest": version["digest"], "progress_version": 0, "reason": "Reviewed",
    })
    assert approved.status_code == 200, approved.text
    plan = approved.json()
    package = _batch_proposal(client, csrf, channel, plan,
                              [_batch_item(plan["current_stage_id"], "one", "Validate request contract")],
                              session_factory, settings, gateway)
    applied = _apply_batch(client, csrf, channel, package)
    assert applied.status_code == 200, applied.text
    work = applied.json()["result"]["items"][0]
    old = _batch_proposal(client, csrf, channel, plan,
                          [_batch_item(plan["current_stage_id"], "two", "Measure storage latency")],
                          session_factory, settings, gateway)
    assert old["state"] == "proposed", old
    revised = _complete_plan_proposal(client, channel, csrf, lead_version, session_factory, settings, gateway,
                                      draft=plan["active"]["content"], base=plan)
    next_revision = revised["history"][0]
    changed = client.post(channel + f"/plans/{next_revision['id']}/decisions", headers=headers(csrf), json={
        "decision": "approve", "digest": next_revision["digest"],
        "progress_version": revised["progress_version"], "reason": "Keep completed scope",
    })
    assert changed.status_code == 200, changed.text
    assert changed.json()["stage_work"][0]["task_id"] == work["task_id"]
    assert _apply_batch(client, csrf, channel, old).status_code == 409
    assert client.get(channel + "/task-batches/latest").json()["state"] == "stale"
    assert client.get(channel + f"/consultations/{consultation_id}").json()["steps"][1]["usage"]["id"] == stopped["usage_id"]
    with engine.connect() as conn:
        assert conn.scalar(text("select count(*) from task where state='idea' and assignee_participant_id is null")) == 1
        assert conn.scalar(text("select count(*) from assignment")) == 0


def test_management_quota_blocks_before_dispatch_and_preserves_audit(
    client, project_chat, session_factory, settings, gateway, engine,
):
    _, channel, csrf, pid, _ = project_chat
    with engine.begin() as conn:
        conn.execute(text("update model_config set cost_input_per_1k=1, cost_output_per_1k=2"))
        conn.execute(text("insert into model_budget (id, scope, scope_id, limit_amount) "
                          "values (gen_random_uuid(), 'project', :pid, 0.001)"), {"pid": pid})
    assert send(client, channel, csrf).status_code == 201
    _run_worker(session_factory, settings, gateway)
    turn = client.get(channel).json()["turn"]
    assert turn["status"] == "blocked" and turn["reason"] == "budget_exceeded"
    assert not turn["can_resume"]
    assert not gateway.calls
    with engine.connect() as conn:
        assert conn.scalar(text("select spent_amount from model_budget")) == 0
        assert conn.scalar(text("select count(*) from model_run where error_code='budget_exceeded'")) == 1


def test_private_stream_filters_bearer_and_former_lead(client, project_chat, session_factory):
    from sqlalchemy import select
    from app.api.v1 import events
    from app.models.auth import AuthSession
    from app.models.pipeline import OutboxEvent
    from app.services.management_chat import PRIVATE_EVENT

    path, channel, csrf, pid, original_lead = project_chat
    successor = _create_participant(client, csrf)
    assert _add_member(client, csrf, project_id=pid, participant_id=successor).status_code == 201
    _login(client, email="member@example.com", password="another long password")
    successor_id = uuid.UUID(successor)
    with session_factory() as db:
        session_id = db.scalar(select(AuthSession.id).where(AuthSession.participant_id == successor_id))
        cursor = db.scalar(select(OutboxEvent.id).order_by(OutboxEvent.id.desc()).limit(1)) or 0
    before = events._revalidate(session_factory, participant_id=successor_id,
                                auth_kind="session", credential_id=session_id)
    assert not before.management_ids
    csrf = _login(client, email="owner@example.com", password="correct horse battery staple")
    changes = client.put(path + "/lead", headers=headers(csrf), json={
        "previous": original_lead, "candidate": successor, "version": 2,
    })
    assert changes.status_code == 200, changes.text
    assert client.post(channel + "/messages", headers=headers(csrf), json={
        "body": "Management text excluded from notifications", "intent": "note", "lead_version": 3,
    }).status_code == 201
    after = events._revalidate(session_factory, participant_id=successor_id,
                               auth_kind="session", credential_id=session_id)
    assert after.management_ids == {uuid.UUID(pid)}
    frames, _ = events._fetch_frames(session_factory, project_ids=after.project_ids,
                                    include_instance=False, last_id=cursor, management_ids=after.management_ids)
    assert any(f"event: {PRIVATE_EVENT}" in frame for frame in frames)
    assert all("Management text excluded" not in frame for frame in frames)
    frames, _ = events._fetch_frames(session_factory, project_ids=after.project_ids,
                                    include_instance=False, last_id=cursor)
    assert all(f"event: {PRIVATE_EVENT}" not in frame for frame in frames)
    assert client.put(path + "/lead", headers=headers(csrf), json={
        "previous": successor, "candidate": original_lead, "version": 3,
    }).status_code == 200
    revoked = events._revalidate(session_factory, participant_id=successor_id,
                                 auth_kind="session", credential_id=session_id)
    assert not revoked.management_ids and uuid.UUID(pid) in revoked.project_ids
    _login(client, email="member@example.com", password="another long password")
    assert client.get(channel).status_code == 404
