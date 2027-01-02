"""Owner workflow through the management worker, PostgreSQL and REST L1."""

import json
import uuid
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest
from sqlalchemy import text
from app.models.repository import RepositoryBinding

from test_strategy_chat_integration import (
    _clean_database, _create_project, _project_with_roles, _run_worker, app, client, csrf_and_owner,
    engine, gateway, headers, send, session_factory, settings,
)
from test_tz03_d1_integration import (
    MEMBER_EMAIL, MEMBER_PASSWORD, _add_member, _assignment_id, _auth, _claim, _command,
    _create_participant, _issue_token, _login, _submit,
)

pytestmark = pytest.mark.integration


def _reply(client, channel, csrf, worker, action=None, body="Please propose the next step", *, with_intro=False):
    session_factory, settings, gateway = worker
    assert send(client, channel, csrf, target="lead", body=body).status_code == 201
    answer = json.dumps({"reply": "Here is my proposal.", "action": action}) if action else "Let's explore the options."
    if with_intro:
        answer = f"I updated the existing specification.\n\n```json\n{answer}\n```"
    gateway.queue = [{"content": answer}]
    _run_worker(session_factory, settings, gateway)
    return client.get(channel).json()


def _proposal_decision(client, channel, csrf, proposal, decision="accept"):
    return client.post(f"{channel}/proposals/{proposal['id']}/decision", headers=headers(csrf),
                       json={"decision": decision, "digest": proposal["digest"]})


def _current(client, task_id):
    return client.get(f"/api/v1/tasks/{task_id}").json()["task"]


def _draft(client, csrf, task, body):
    response = client.post(f"/api/v1/tasks/{task['id']}/spec-revisions", headers=headers(csrf),
                           json={"body": body, "expected_version": task["version"]})
    assert response.status_code == 201, response.text
    return response.json()["spec_revision"]


def _spec_decision(client, csrf, task, revision_id, decision="approve"):
    path = f"/api/v1/tasks/{task['id']}/spec-revisions/{revision_id}/decision"
    return client.post(path, headers=headers(csrf), json={"expected_version": task["version"], "decision": decision})


def test_strategy_to_approved_spec(client, csrf_and_owner, session_factory, settings, gateway, engine):
    csrf, owner = csrf_and_owner
    worker = (session_factory, settings, gateway)
    setup = _project_with_roles(client, csrf, owner)
    strategy = setup["channel"]
    assert not _reply(client, strategy, csrf, worker)["proposals"]
    batch = {"kind": "create_tasks", "directions": [{"ref": "ux", "code": "UX", "name": "Workspace"}],
             "tasks": [{"ref": "root", "title": "Design", "description": "Design the workspace",
                        "goal": "Enable a usable workspace", "reason": "Owners need it", "direction_ref": "ux"},
                       {"ref": "child", "title": "Validate", "description": "Check the design",
                        "goal": "Record a result", "reason": "Avoid untested changes",
                        "parent_ref": "root", "depends_on": ["root"]}]}
    declined = _reply(client, strategy, csrf, worker, batch)["proposals"][-1]
    assert _proposal_decision(client, strategy, csrf, declined, "reject").status_code == 200
    assert client.get(setup["path"] + "/tasks").json()["tasks"] == []

    proposal = _reply(client, strategy, csrf, worker, batch)["proposals"][-1]
    good = _proposal_decision(client, strategy, csrf, proposal)
    assert good.status_code == 200, good.text
    replay = _proposal_decision(client, strategy, csrf, proposal)
    assert replay.json() == good.json()
    root_id, child_id = good.json()["proposal"]["result"]["task_ids"]
    root, child = _current(client, root_id), _current(client, child_id)
    assert root["direction_id"] == child["direction_id"] and child["parent_task_id"] == root_id
    assert root["state"] == child["state"] == "idea"
    assert root["spec_state"] == "empty"

    management = setup["path"] + f"/tasks/{child_id}/management/channel"
    assert client.get(management).json()["messages"] == []
    other_project = _create_project(client, csrf, slug="outside")
    other_channel = f"/api/v1/projects/{other_project['id']}/tasks/{child_id}/management/channel"
    assert client.get(other_channel).status_code == 404
    draft = {"kind": "draft_spec", "body": "# Requirements\n\nCheck the workspace."}
    proposal = _reply(client, management, csrf, worker, draft, "Draft the specification")["proposals"][-1]
    saved = _proposal_decision(client, management, csrf, proposal)
    assert saved.status_code == 200, saved.text
    first = saved.json()["proposal"]["result"]["spec_revision_id"]
    before_edit = _current(client, child_id)
    assert before_edit["working_spec_revision_id"] == first and before_edit["approved_spec_revision_id"] is None
    draft["body"] += "\n\nAlso check keyboard navigation."
    turn = _reply(client, management, csrf, worker, draft, "Revise the existing draft", with_intro=True)
    assert turn["messages"][-1]["body"] == "Here is my proposal."
    assert _current(client, child_id)["working_spec_revision_id"] == first
    proposal = turn["proposals"][-1]
    assert proposal["payload"]["body"] == draft["body"]
    assert "Check the workspace." in gateway.calls[-1]["messages"][1]["content"]
    revised = _proposal_decision(client, management, csrf, proposal)
    assert revised.status_code == 200, revised.text
    second = revised.json()["proposal"]["result"]["spec_revision_id"]
    assert _spec_decision(client, csrf, before_edit, first).json()["reason_code"] == "stale_version"
    current = _current(client, child_id)
    assert _spec_decision(client, csrf, current, second, "discuss").status_code == 200
    assert _spec_decision(client, csrf, _current(client, child_id), second, "return").status_code == 200
    approved = _spec_decision(client, csrf, _current(client, child_id), second)
    assert approved.status_code == 200, approved.text
    spec_response = client.get(f"/api/v1/tasks/{child_id}/spec-revisions").json()
    assert spec_response["approved_spec_revision_id"] == second
    assert [item["id"] for item in spec_response["spec_revisions"]] == [first, second]
    assert all(item["created_by"] == setup["manager"]["participant_id"] for item in spec_response["spec_revisions"])
    thread_id = client.get(management).json()["id"]
    assert spec_response["spec_revisions"][1]["origin"]["discussion_id"] == thread_id
    assert client.get(f"/api/v1/discussions/{thread_id}").status_code == 404
    with engine.connect() as conn:
        assert conn.scalar(text("select count(*) from task")) == 2
        assert conn.scalar(text("select count(*) from task_dependency")) == 1
        assert conn.scalar(text("select count(*) from assignment")) == 0
        assert conn.scalar(text("select count(*) from run")) == 0


def test_direct_task_edits_keep_execution_pinned(client, csrf_and_owner, app):
    csrf, owner = csrf_and_owner
    setup = _project_with_roles(client, csrf, owner)
    path = setup["path"]
    project_id = setup["project"]["id"]
    response = client.post(path + "/tasks", headers=headers(csrf), json={"title": "Direct", "spec_workflow": True})
    task = response.json()["task"]
    task_id = task["id"]
    assert task["spec_state"] == "empty"
    planned = _command(client, csrf, task_id, "plan", task["version"]).json()["task"]
    first = _draft(client, csrf, planned, "# First approved requirements")
    stale = _spec_decision(client, csrf, planned, first["id"])
    assert stale.status_code == 409 and stale.json()["reason_code"] == "stale_version"
    current = _current(client, task_id)
    blocked = _command(client, csrf, task_id, "start", current["version"], assignee_participant_id=owner)
    assert blocked.status_code == 409 and blocked.json()["reason_code"] == "spec_approval_required"
    approved = _spec_decision(client, csrf, current, first["id"]).json()["task"]
    assert approved["state"] == "planned" and approved["assignee_participant_id"] is None
    started = _command(client, csrf, task_id, "start", approved["version"], assignee_participant_id=owner)
    assert started.status_code == 200, started.text
    assignment_id = _assignment_id(app, task_id)
    token = _issue_token(client, csrf, project_id=project_id, assignment_id=assignment_id)["raw_token"]
    claim = _claim(client, token, assignment_id, 1)
    assert claim.status_code == 200, claim.text
    assert claim.json()["assignment"]["claim_spec_revision_id"] == first["id"]

    second = _draft(client, csrf, _current(client, task_id), "# Revised proposed requirements")
    route = f"/api/v1/harness/assignments/{assignment_id}"
    held = client.get(route, headers=_auth(token)).json()["assignment"]
    assert held["spec_revision"]["id"] == first["id"]
    approved = _spec_decision(client, csrf, _current(client, task_id), second["id"])
    assert approved.status_code == 200, approved.text
    held = client.get(route, headers=_auth(token)).json()["assignment"]
    assert held["spec_revision"]["id"] == first["id"]
    stale = _submit(client, token, assignment_id, 2)
    assert stale.status_code == 409 and stale.json()["reason_code"] == "stale_spec"
    refreshed = _claim(client, token, assignment_id, 2)
    assert refreshed.status_code == 200, refreshed.text
    assert refreshed.json()["assignment"]["claim_spec_revision_id"] == second["id"]
    execution = f"/api/v1/tasks/{task_id}/execution"
    assert client.get(execution).json()["state"] == "received"
    confirmed = client.post(route + "/renew", headers={**_auth(token), "Idempotency-Key": uuid.uuid4().hex},
                            json={"version": refreshed.json()["assignment"]["version"], "work_started": True})
    assert confirmed.status_code == 200, confirmed.text
    assert confirmed.json()["assignment"]["work_started_at"]
    assert client.get(execution).json()["state"] == "running"


def test_executor_proposal_uses_approved_spec_and_applies_once(
    client, csrf_and_owner, app, session_factory, settings, gateway, engine,
):
    csrf, owner = csrf_and_owner
    setup = _project_with_roles(client, csrf, owner)
    path = setup["path"]
    task = client.post(path + "/tasks", headers=headers(csrf),
                       json={"title": "Executor proposal", "spec_workflow": True}).json()["task"]
    task_id = task["id"]
    planned = _command(client, csrf, task_id, "plan", task["version"]).json()["task"]
    first = _draft(client, csrf, planned, "# Approved assignment requirements")
    assert _spec_decision(client, csrf, _current(client, task_id), first["id"]).status_code == 200
    _draft(client, csrf, _current(client, task_id), "# New working draft")
    channel = path + f"/tasks/{task_id}/management/channel"
    worker = (session_factory, settings, gateway)
    action = {"kind": "assign_executor", "participant_id": owner, "reason": "Owner can deliver this pilot."}

    stale = _reply(client, channel, csrf, worker, action)["proposals"][-1]
    assert stale["payload"]["spec_revision_id"] == first["id"]
    assert "Approved assignment requirements" in gateway.calls[-1]["messages"][1]["content"]
    _draft(client, csrf, _current(client, task_id), "# Another draft")
    assert _proposal_decision(client, channel, csrf, stale).status_code == 409
    declined = _reply(client, channel, csrf, worker, action)["proposals"][-1]
    assert _proposal_decision(client, channel, csrf, declined, "reject").status_code == 200
    with engine.connect() as conn:
        assert conn.scalar(text("select count(*) from assignment")) == 0

    proposal = _reply(client, channel, csrf, worker, action)["proposals"][-1]
    assigned = _proposal_decision(client, channel, csrf, proposal)
    assert assigned.status_code == 200, assigned.text
    assert assigned.json() == _proposal_decision(client, channel, csrf, proposal).json()
    assignment_id = _assignment_id(app, task_id)
    assert str(assignment_id) == assigned.json()["proposal"]["result"]["assignment_id"]
    assert _current(client, task_id)["assignee_participant_id"] == owner
    task_path = f"/api/v1/tasks/{task_id}"
    assert client.get(task_path + "/execution").json()["state"] == "assigned"
    pack = client.get(task_path + "/assignment-package")
    assert pack.status_code == 200, pack.text
    package = pack.json()
    assert package["spec_revision_id"] == first["id"]
    assert "# Approved assignment requirements" in package["markdown"]
    assert "Another draft" not in package["markdown"]
    body = {"expected_version": package["task_version"], "assignment_id": assignment_id,
            "spec_revision_id": package["spec_revision_id"]}
    delivery = task_path + "/assignment-package/delivery"
    sent = client.post(delivery, headers=headers(csrf), json=body)
    assert sent.status_code == 200, sent.text
    assert client.post(delivery, headers=headers(csrf), json=body).json() == sent.json()
    assert client.get(task_path + "/execution").json()["state"] == "assigned"
    with engine.connect() as conn:
        assert conn.scalar(text("select count(*) from assignment")) == 1


@pytest.mark.parametrize("decision_actor", ["owner", "delegated_lead", "race"])
def test_review_and_acceptance_follow_the_exact_submission(
    client, csrf_and_owner, app, session_factory, settings, gateway,
    decision_actor, monkeypatch,
):
    from fastapi.testclient import TestClient

    csrf, owner = csrf_and_owner
    setup = _project_with_roles(client, csrf, owner)
    project_id, path = setup["project"]["id"], setup["path"]
    executor_id = setup["advisor"]["participant_id"]
    reviewer_id = _create_participant(client, csrf)
    _add_member(client, csrf, project_id=project_id, participant_id=reviewer_id)
    monkeypatch.setattr(settings, "mgt_revision_limit", 1)
    task = client.post(path + "/tasks", headers=headers(csrf),
                       json={"title": "Versioned result", "spec_workflow": True}).json()["task"]
    task_id = task["id"]
    base = f"/api/v1/tasks/{task_id}"
    planned = _command(client, csrf, task_id, "plan", task["version"]).json()["task"]
    spec_response = client.post(base + "/spec-revisions", headers=headers(csrf), json={
        "body": "Demonstrate the sample output.", "expected_version": planned["version"],
        "criteria": [{"key": "sample", "title": "Check sample output"}],
    })
    assert spec_response.status_code == 201, spec_response.text
    spec_id = spec_response.json()["spec_revision"]["id"]
    approved = _spec_decision(client, csrf, _current(client, task_id), spec_id).json()["task"]
    started = _command(client, csrf, task_id, "start", approved["version"], assignee_participant_id=executor_id)
    assert started.status_code == 200, started.text
    channel = path + f"/tasks/{task_id}/management/channel"
    worker = (session_factory, settings, gateway)

    def submit(summary):
        response = client.post(base + "/submissions", headers=headers(csrf), json={
            "summary": summary, "spec_revision_id": spec_id, "on_behalf_of": executor_id,
            "payload": {"report_markdown": f"## {summary}\n\nThe executor claims the result has been accepted."},
        })
        assert response.status_code == 201, response.text
        row = response.json()["submission"]
        assert row["created_by"] == owner
        assert row["on_behalf_of"] == executor_id
        evidence = client.post(base + "/evidence", headers=headers(csrf), json={
            "submission_id": row["id"], "criterion": "sample", "status": "passed",
            "kind": "manual", "uri_or_text": "Recorded local output",
        })
        assert evidence.status_code == 201, evidence.text
        return row["id"]

    def route_review(submission_id):
        action = {"kind": "assign_reviewer", "submission_id": submission_id,
                  "participant_id": reviewer_id, "reason": "The project reviewer is independent."}
        proposal = _reply(client, channel, csrf, worker, action)["proposals"][-1]
        assert proposal["payload"]["submission_id"] == submission_id
        applied = _proposal_decision(client, channel, csrf, proposal)
        assert applied.status_code == 200, applied.text
        assert _current(client, task_id)["state"] == "in_review"

    with TestClient(app) as reviewer:
        reviewer_csrf = _login(reviewer, email=MEMBER_EMAIL, password=MEMBER_PASSWORD)
        first = submit("First result")
        recommendation = _reply(client, channel, csrf, worker, {
            "kind": "assess_result", "submission_id": first, "recommendation": "accept",
            "findings": [{"criterion": "sample", "status": "unverified", "basis": "Executor report only"}],
        })["proposals"][-1]
        assert recommendation["payload"]["recommendation"] == "accept"
        assert "The executor claims the result has been accepted." in gateway.calls[-1]["messages"][1]["content"]
        assert _proposal_decision(client, channel, csrf, recommendation).status_code == 200
        assert client.get(base + "/result-acceptance").json()["decisions"] == []
        assert _current(client, task_id)["state"] == "in_progress"
        route_review(first)
        feedback = reviewer.post(base + "/reviews", headers=headers(reviewer_csrf), json={
            "submission_id": first, "verdict": "request_changes", "comment": "Handle an empty value.",
        })
        assert feedback.status_code == 201, feedback.text
        old_review_id = feedback.json()["review"]["id"]
        correction = {"kind": "request_revision", "submission_id": first, "review_id": old_review_id,
                      "reason": "Correct the empty value. " + "The reported sample check did not cover it. " * 7,
                      "findings": [{"criterion": "sample",
                          "basis": "Empty value returned an error", "expected": "Return an empty result",
                          "verification": "Check the empty sample"}]}
        proposed = _reply(client, channel, csrf, worker, correction)["proposals"][-1]
        extra_requirement = {**correction, "findings": [{**correction["findings"][0], "criterion": "new-scope"}]}
        extra = _reply(client, channel, csrf, worker, extra_requirement)["proposals"][-1]
        denial = _proposal_decision(client, channel, csrf, extra)
        assert denial.status_code == 409 and denial.json()["reason_code"] == "revision_requires_approved_criterion"
        applied = _proposal_decision(client, channel, csrf, proposed)
        assert applied.status_code == 200, applied.text
        second = submit("Corrected result")
        route_review(second)
        new_feedback = reviewer.post(base + "/reviews", headers=headers(reviewer_csrf), json={
            "submission_id": second, "verdict": "request_changes", "comment": "Review still pending.",
        })
        assert new_feedback.status_code == 201, new_feedback.text
        feedback_id = new_feedback.json()["review"]["id"]
        known_proposals = client.get(channel).json()["proposals"]
        limited = _reply(client, channel, csrf, worker, {
            **correction, "submission_id": second, "review_id": feedback_id,
        })
        assert limited["proposals"] == known_proposals
        assert "project owner must decide" in limited["messages"][-1]["body"]
        resolved = client.post(base + f"/reviews/{feedback_id}/resolve", headers=headers(csrf),
                               json={"comment": "Checked again against the approved requirement."})
        assert resolved.is_success, resolved.text
        checked = reviewer.post(base + "/reviews", headers=headers(reviewer_csrf), json={
            "submission_id": second, "verdict": "approve", "comment": "Both sample cases passed.",
        })
        assert checked.status_code == 201, checked.text
        denied = reviewer.post(base + "/result-acceptance", headers=headers(reviewer_csrf), json={
            "expected_version": _current(client, task_id)["version"], "submission_id": second, "reason": "Not authorized",
        })
        assert denied.status_code == 403

    current = _current(client, task_id)
    accepted_data = {"expected_version": current["version"], "submission_id": second,
                     "reason": "Independent review passed.", "limitations": "Scope is the two sample cases."}
    endpoint = base + "/result-acceptance"
    assert client.post(endpoint, headers=headers(csrf), json={
        **accepted_data, "submission_id": first,
    }).json()["reason_code"] == "stale_submission"
    assert client.post(endpoint, headers=headers(csrf), json={
        **accepted_data, "review_id": old_review_id,
    }).status_code == 409
    accepted_data["review_id"] = checked.json()["review"]["id"]
    if decision_actor == "owner":
        accepted = client.post(endpoint, headers=headers(csrf), json=accepted_data)
        assert accepted.status_code == 200, accepted.text
        assert client.post(endpoint, headers=headers(csrf), json=accepted_data).json() == accepted.json()
    else:
        lead_id = _create_participant(client, csrf, handle="acceptance-admin", email="acceptance-admin@example.invalid")
        _add_member(client, csrf, project_id=project_id, participant_id=lead_id, role="admin")
        lead = client.get(path + "/management/state").json()
        assigned = client.put(path + "/lead", headers=headers(csrf), json={
            "previous": lead["lead_id"], "candidate": lead_id, "version": lead["lead_version"],
        })
        assert assigned.status_code == 200, assigned.text
        with TestClient(app) as delegated:
            delegated_csrf = _login(delegated, email="acceptance-admin@example.invalid", password=MEMBER_PASSWORD)
            if decision_actor == "delegated_lead":
                accepted = delegated.post(endpoint, headers=headers(delegated_csrf), json=accepted_data)
                assert accepted.status_code == 200, accepted.text
                assert accepted.json()["decision"]["approver_participant_id"] == lead_id
            else:
                ready = Barrier(2, timeout=15)

                def decide(http, token):
                    ready.wait()
                    return http.post(endpoint, headers=headers(token), json=accepted_data)

                with ThreadPoolExecutor(max_workers=2) as pool:
                    responses = [job.result(timeout=30) for job in (
                        pool.submit(decide, client, csrf), pool.submit(decide, delegated, delegated_csrf),
                    )]
                assert sorted(r.status_code for r in responses) == [200, 409]
                accepted = next(r for r in responses if r.status_code == 200)
                rejected = next(r for r in responses if r.status_code == 409)
                assert rejected.json()["reason_code"] == "result_already_accepted"
                assert len(client.get(endpoint).json()["decisions"]) == 1
    assert accepted.json()["decision"]["subject_snapshot"]["submission_id"] == second
    assert _current(client, task_id)["state"] == "in_review"
    assert client.get(base + "/execution").json()["state"] == "accepted"
    history = client.get(base + "/submissions").json()["submissions"]
    assert [row["id"] for row in history] == [first, second]
    assert history[0]["rework"] == correction["findings"]
    assert history[1]["acceptance"][0]["id"] == accepted.json()["decision"]["id"]
    with session_factory() as db:
        db.add(RepositoryBinding(project_id=uuid.UUID(project_id), owner="fixture", name="result",
                                 created_by=uuid.UUID(owner)))
        db.commit()
    close = _command(client, csrf, task_id, "approve", _current(client, task_id)["version"])
    assert close.status_code == 409 and close.json()["reason_code"] == "publication_required"
    assert _current(client, task_id)["state"] == "in_review"
    replacement = _draft(client, csrf, _current(client, task_id), "Replacement requirements")
    assert _spec_decision(client, csrf, _current(client, task_id), replacement["id"]).status_code == 200
    stale = client.post(endpoint, headers=headers(csrf), json={
        **accepted_data, "expected_version": _current(client, task_id)["version"],
    })
    assert stale.status_code == 409
    assert _current(client, task_id)["state"] == "in_progress"


@pytest.mark.parametrize("outcome", ["unavailable", "revoked", "stopped", "provider_failure"])
def test_executor_proposal_does_not_apply_without_current_authority(
    client, csrf_and_owner, session_factory, settings, gateway, engine, outcome,
):
    csrf, owner = csrf_and_owner
    setup = _project_with_roles(client, csrf, owner)
    path = setup["path"]
    task = client.post(path + "/tasks", headers=headers(csrf),
                       json={"title": "Assignment authority", "spec_workflow": True}).json()["task"]
    task_id = task["id"]
    planned = _command(client, csrf, task_id, "plan", task["version"]).json()["task"]
    draft = _draft(client, csrf, planned, "A reviewed test requirement.")
    assert _spec_decision(client, csrf, _current(client, task_id), draft["id"]).status_code == 200
    channel = path + f"/tasks/{task_id}/management/channel"
    action = {"kind": "assign_executor", "participant_id": owner, "reason": "Owner can deliver this fixture."}
    worker = (session_factory, settings, gateway)
    if outcome == "unavailable":
        action["participant_id"] = str(uuid.uuid4())
        view = _reply(client, channel, csrf, worker, action)
        assert view["proposals"] == []
        assert "No executor was assigned" in view["messages"][-1]["body"]
    elif outcome == "revoked":
        proposal = _reply(client, channel, csrf, worker, action)["proposals"][-1]
        lead = client.get(path + "/management/state").json()
        replaced = client.put(path + "/lead", headers=headers(csrf), json={
            "previous": lead["lead_id"], "candidate": owner, "version": lead["lead_version"],
        })
        assert replaced.status_code == 200, replaced.text
        denied = _proposal_decision(client, channel, csrf, proposal)
        assert denied.status_code == 409 and denied.json()["reason_code"] == "stale_management_proposal"
    else:
        sent = send(client, channel, csrf, target="lead", body="Propose an executor")
        turn = sent.json()["turns"][0]
        if outcome == "stopped":
            def stop(_):
                result = client.post(channel + f"/turns/{turn['id']}/stop", headers=headers(csrf),
                                     json={"generation": turn["generation"]})
                assert result.status_code == 200, result.text
            gateway.after_call = stop
            gateway.queue = [{"content": json.dumps({"reply": "Proposed executor", "action": action})}]
        else:
            gateway.fail_status = 503
        _run_worker(*worker)
        view = client.get(channel).json()
        assert view["proposals"] == []
        assert len(gateway.calls) == 1
        assert view["turns"][0]["status"] == "blocked"
    assert _current(client, task_id)["state"] == "planned"
    with engine.connect() as conn:
        assert conn.scalar(text("select count(*) from assignment")) == 0


def test_executor_cannot_accept_even_as_project_owner(client, csrf_and_owner):
    csrf, owner = csrf_and_owner
    setup = _project_with_roles(client, csrf, owner)
    task = client.post(setup["path"] + "/tasks", headers=headers(csrf),
                       json={"title": "Owner is the executor", "spec_workflow": True}).json()["task"]
    task_id = task["id"]
    base = f"/api/v1/tasks/{task_id}"
    planned = _command(client, csrf, task_id, "plan", task["version"]).json()["task"]
    draft = client.post(base + "/spec-revisions", headers=headers(csrf), json={
        "body": "Demonstrate the sample.", "expected_version": planned["version"],
        "criteria": [{"key": "sample", "title": "Sample", "required": False}],
    }).json()["spec_revision"]
    approved = _spec_decision(client, csrf, _current(client, task_id), draft["id"]).json()["task"]
    started = _command(client, csrf, task_id, "start", approved["version"], assignee_participant_id=owner)
    assert started.status_code == 200, started.text
    submitted = client.post(base + "/submissions", headers=headers(csrf),
                            json={"summary": "Sample output", "spec_revision_id": draft["id"]})
    assert submitted.status_code == 201, submitted.text
    reviewing = _command(client, csrf, task_id, "submit_review", _current(client, task_id)["version"])
    assert reviewing.status_code == 200, reviewing.text
    endpoint = base + "/result-acceptance"
    denied = client.post(endpoint, headers=headers(csrf), json={
        "expected_version": reviewing.json()["task"]["version"],
        "submission_id": submitted.json()["submission"]["id"], "reason": "The executor is also the owner.",
    })
    assert denied.status_code == 403 and denied.json()["reason_code"] == "independent_acceptance_required"
    assert client.get(endpoint).json()["decisions"] == []
