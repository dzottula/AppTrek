"""Strategy channel: separate persistent discussion with lead and advisor on PostgreSQL."""
import uuid

import pytest
from sqlalchemy import text

from test_colleague_runtime_integration import (
    _clean_database, _create_colleague, _create_config, _create_provider, _create_project,
    _run_worker, app, client, csrf_and_owner, engine, gateway, session_factory, settings,
)
from test_dog01_colleague_lifecycle_integration import (
    _add_member, _create_participant, _create_task,
)

pytestmark = pytest.mark.integration


def headers(csrf):
    return {"X-CSRF-Token": csrf, "Idempotency-Key": str(uuid.uuid4())}


def _project_with_roles(client, csrf, owner, *, advisory=True, slug="alpha", config=None,
                        prefix=""):
    project = _create_project(client, csrf, slug=slug)
    if config is None:
        provider = _create_provider(client, csrf)
        config = _create_config(client, csrf, provider["id"])
    manager = _create_colleague(client, csrf, config["id"], handle=prefix + "manager")
    advisor = _create_colleague(client, csrf, config["id"], handle=prefix + "advisor")
    for who in (manager["participant_id"], advisor["participant_id"]):
        assert _add_member(client, csrf, project_id=project["id"], participant_id=who).status_code == 201
    path = "/api/v1/projects/" + project["id"]
    result = client.put(path + "/lead", headers=headers(csrf), json={
        "previous": owner, "candidate": manager["participant_id"], "version": 1,
    })
    assert result.status_code == 200, result.text
    if advisory:
        state = client.get(path + "/management/state").json()
        result = client.put(path + "/management/settings", headers=headers(csrf), json={
            "advisor_id": advisor["participant_id"], "advisor_version": state["advisor_version"],
            "lead_version": state["lead_version"], "policy_version": state["policy_version"],
            "mode": state["mode"],
        })
        assert result.status_code == 200, result.text
    return {"project": project, "path": path, "channel": path + "/strategy/channel",
            "manager": manager, "advisor": advisor, "config": config}


def send(client, channel, csrf, *, target, body="Discuss the project direction.", key=None):
    view = client.get(channel).json()
    return client.post(channel + "/messages", headers=key or headers(csrf), json={
        "body": body, "target": target,
        "lead_version": view["lead_version"], "advisor_version": view["advisor_version"],
    })


def test_strategy_channel_lead_advisor_and_all(client, csrf_and_owner, session_factory, settings, gateway, engine):
    csrf, owner = csrf_and_owner
    setup = _project_with_roles(client, csrf, owner, advisory=True)
    channel, pid = setup["channel"], setup["project"]["id"]
    initial = client.get(channel).json()
    assert initial["id"] is None and initial["messages"] == [] and initial["turns"] == []
    assert initial["participants"]["lead"]["participant_id"] == setup["manager"]["participant_id"]
    assert initial["participants"]["lead"]["available"] is True
    assert initial["participants"]["advisor"]["available"] is True

    first = send(client, channel, csrf, target="lead", body="What is our strategy?")
    assert first.status_code == 201, first.text
    assert first.json()["message"]["author_role"] == "owner"
    assert first.json()["turns"][0]["target"] == "lead"
    assert first.json()["turns"][0]["status"] == "queued"
    gateway.queue = [{"content": "Lead strategic answer."}]
    _run_worker(session_factory, settings, gateway)
    view = client.get(channel).json()
    assert [item["author_role"] for item in view["messages"]] == ["owner", "lead"]
    assert view["messages"][1]["body"] == "Lead strategic answer."
    assert view["turns"][0]["status"] == "completed"
    assert view["turns"][0]["usage"]["prompt_tokens"] == 10

    second = send(client, channel, csrf, target="advisor", body="Advisor, review the risks.")
    assert second.status_code == 201, second.text
    gateway.queue = [{"content": "Advisor risk assessment."}]
    _run_worker(session_factory, settings, gateway)
    view = client.get(channel).json()
    assert view["messages"][-1]["author_role"] == "advisor"
    assert view["messages"][-1]["body"] == "Advisor risk assessment."

    third = send(client, channel, csrf, target="all", body="Both: propose major stages.")
    assert third.status_code == 201, third.text
    assert {turn["target"] for turn in third.json()["turns"]} == {"lead", "advisor"}
    gateway.queue = [{"content": "Lead stages."}, {"content": "Advisor stages."}]
    _run_worker(session_factory, settings, gateway)
    _run_worker(session_factory, settings, gateway)
    view = client.get(channel).json()
    answers = [item for item in view["messages"] if item["author_role"] in ("lead", "advisor")]
    assert [item["body"] for item in answers[-2:]] == ["Lead stages.", "Advisor stages."]
    assert {turn["status"] for turn in view["turns"]} == {"completed"}
    assert len(gateway.calls) == 4
    assert "strategic discussion" in gateway.calls[0]["messages"][0]["content"]
    assert "technical advisor" in gateway.calls[1]["messages"][0]["content"]
    assert "Project roles:" in gateway.calls[0]["messages"][1]["content"]
    assert "priority=" not in gateway.calls[0]["messages"][1]["content"]

    other = _project_with_roles(client, csrf, owner, advisory=True, slug="beta",
                                config=setup["config"], prefix="b")
    assert client.get(other["channel"]).json()["messages"] == []
    assert client.get(other["channel"]).json()["id"] is None
    count = len(view["messages"])
    send(client, other["channel"], csrf, target="lead", body="Other project topic.")
    assert [item["body"] for item in client.get(other["channel"]).json()["messages"]] == ["Other project topic."]
    assert len(client.get(channel).json()["messages"]) == count

    assert client.get(setup["path"] + "/management/channel").json()["messages"] == []
    assert client.get(setup["path"] + "/discussions").json()["discussions"] == []
    assert client.get(other["path"] + "/strategy/channel").status_code == 200
    with engine.connect() as conn:
        assert conn.scalar(text("select count(*) from discussion where kind = 'strategy'")) == 2


def test_strategy_requires_assigned_colleagues(client, csrf_and_owner):
    csrf, owner = csrf_and_owner
    project = _create_project(client, csrf)
    channel = "/api/v1/projects/" + project["id"] + "/strategy/channel"
    view = client.get(channel).json()
    assert view["participants"]["lead"]["participant_id"] == owner
    assert view["participants"]["lead"]["available"] is False
    assert view["participants"]["lead"]["reason"] == "human_participant"
    assert view["participants"]["advisor"]["participant_id"] is None
    assert view["participants"]["advisor"]["reason"] == "advisor_missing"
    missing = client.post(channel + "/messages", headers=headers(csrf), json={
        "body": "Anybody there?", "target": "advisor",
        "lead_version": view["lead_version"], "advisor_version": view["advisor_version"],
    })
    assert missing.status_code == 409 and missing.json()["reason_code"] == "advisor_missing"
    assert client.get(channel).json()["messages"] == []
    sent = client.post(channel + "/messages", headers=headers(csrf), json={
        "body": "Message for a human lead.", "target": "lead",
        "lead_version": view["lead_version"], "advisor_version": view["advisor_version"],
    })
    assert sent.status_code == 201, sent.text
    assert sent.json()["turns"][0]["status"] == "blocked"
    assert sent.json()["turns"][0]["reason"] == "human_participant"
    saved = client.get(channel).json()
    assert [item["body"] for item in saved["messages"]] == ["Message for a human lead."]
    all_targets = client.post(channel + "/messages", headers=headers(csrf), json={
        "body": "To everyone.", "target": "all",
        "lead_version": view["lead_version"], "advisor_version": view["advisor_version"],
    })
    assert all_targets.status_code == 409 and all_targets.json()["reason_code"] == "advisor_missing"


def test_strategy_history_survives_reassignment_and_stale_turn_is_blocked(
    client, csrf_and_owner, session_factory, settings, gateway,
):
    csrf, owner = csrf_and_owner
    setup = _project_with_roles(client, csrf, owner, advisory=True)
    channel, path = setup["channel"], setup["path"]
    manager = setup["manager"]["participant_id"]
    assert send(client, channel, csrf, target="lead", body="First question.").status_code == 201
    gateway.queue = [{"content": "First answer."}]
    _run_worker(session_factory, settings, gateway)
    successor = _create_participant(client, csrf)
    assert _add_member(client, csrf, project_id=setup["project"]["id"], participant_id=successor,
                       role="admin").status_code == 201

    def reassign(previous, candidate):
        state = client.get(path + "/management/state").json()
        response = client.put(path + "/lead", headers=headers(csrf), json={
            "previous": previous, "candidate": candidate, "version": state["lead_version"],
        })
        assert response.status_code == 200, response.text

    reassign(manager, successor)
    kept = client.get(channel).json()
    assert [item["body"] for item in kept["messages"]] == ["First question.", "First answer."]
    assert kept["participants"]["lead"]["participant_id"] == successor

    reassign(successor, manager)
    third = send(client, channel, csrf, target="lead", body="Answer before reassignment.")
    assert third.status_code == 201, third.text
    reassign(manager, successor)
    calls = len(gateway.calls)
    _run_worker(session_factory, settings, gateway)
    assert len(gateway.calls) == calls
    view = client.get(channel).json()
    assert view["messages"][-1]["body"] == "Answer before reassignment."
    assert view["turns"][-1]["status"] == "blocked"
    assert view["turns"][-1]["reason"] == "stale_assignment"


def test_strategy_stop_resume_and_model_failure(
    client, csrf_and_owner, session_factory, settings, gateway,
):
    csrf, owner = csrf_and_owner
    setup = _project_with_roles(client, csrf, owner, advisory=True)
    channel = setup["channel"]
    sent = send(client, channel, csrf, target="lead", body="Slow question.")
    run_id = sent.json()["turns"][0]["id"]
    generation = sent.json()["turns"][0]["generation"]
    stopped = client.post(channel + f"/turns/{run_id}/stop", headers=headers(csrf),
                          json={"generation": generation})
    assert stopped.status_code == 200 and stopped.json()["status"] == "blocked"
    assert stopped.json()["reason"] == "turn_stopped" and stopped.json()["can_resume"] is True
    resumed = client.post(channel + f"/turns/{run_id}/resume", headers=headers(csrf),
                          json={"generation": generation})
    assert resumed.status_code == 200 and resumed.json()["status"] == "queued"
    gateway.fail_status = 503
    _run_worker(session_factory, settings, gateway)
    view = client.get(channel).json()
    assert view["turns"][0]["status"] == "blocked"
    assert view["turns"][0]["reason"]
    assert [item["body"] for item in view["messages"]] == ["Slow question."]
    gateway.fail_status = None


def test_plan_manager_context_gets_tasks_and_strategy_digest(
    client, csrf_and_owner, session_factory, settings, gateway, engine,
):
    csrf, owner = csrf_and_owner
    setup = _project_with_roles(client, csrf, owner, advisory=True)
    pid, path, channel = setup["project"]["id"], setup["path"], setup["channel"]
    task = _create_task(client, csrf, project_id=pid)
    with engine.begin() as conn:
        conn.execute(text("update task set priority = 'high', assignee_participant_id = :who where id = :id"),
                     {"who": setup["manager"]["participant_id"], "id": task["id"]})
    goal = send(client, channel, csrf, target="lead", body="Strategic goal: launch the MVP in Q2.")
    assert goal.status_code == 201, goal.text
    gateway.queue = [{"content": "Noted."}, {"content": "Plan analysis: task 1 is high priority."}]
    _run_worker(session_factory, settings, gateway)
    request = client.post(path + "/management/channel/messages", headers=headers(csrf), json={
        "body": "Analyse the plan and propose the next step.",
        "intent": "request_reply", "lead_version": client.get(channel).json()["lead_version"],
    })
    assert request.status_code == 201, request.text
    _run_worker(session_factory, settings, gateway)
    strategy_call, plan_call = gateway.calls[0], gateway.calls[-1]
    strategy_user = strategy_call["messages"][1]["content"]
    assert "Strategic goal: launch the MVP in Q2." in strategy_user
    assert "priority=" not in strategy_user
    plan_user = plan_call["messages"][1]["content"]
    assert "Strategic discussion" in plan_user
    assert "Strategic goal: launch the MVP in Q2." in plan_user
    assert "#1 [idea] Task | priority=high | assignee=" in plan_user
    assert "| assignee=unassigned" not in plan_user
    assert "project lead" in plan_call["messages"][0]["content"].lower()
