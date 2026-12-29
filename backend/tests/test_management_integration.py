"""Project roles, policy history and optimistic concurrency on PostgreSQL."""
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest
from sqlalchemy import text

from test_dog01_colleague_lifecycle_integration import (
    _add_member, _bootstrap, _clean_database, _create_colleague, _create_config,
    _create_participant, _create_project, _create_provider, _lifecycle,
    app, client, engine, settings,
)

pytestmark = pytest.mark.integration


def headers(csrf):
    return {"X-CSRF-Token": csrf, "Idempotency-Key": str(uuid.uuid4())}


def change(who, mode="a2"):
    return dict(advisor_id=who, mode=mode, lead_version=1, advisor_version=0, policy_version=1)


@pytest.mark.parametrize("kind", ["human", "external", "internal"])
def test_advisor(client, engine, kind):
    csrf, owner = _bootstrap(client)
    pid = _create_project(client, csrf)["id"]
    path = "/api/v1/projects/" + pid
    url = path + "/management/settings"
    initial = client.get(path + "/management/state").json()
    assert initial["advisor_id"] is None and initial["mode"] == "a1"
    assert initial["blockers"] == ["advisor_missing"]
    if kind == "human":
        who = _create_participant(client, csrf)
    else:
        opts = {}
        if kind == "internal":
            provider = _create_provider(client, csrf)
            config = _create_config(client, csrf, provider["id"])
            opts = {"config_id": config["id"], "persona": "Technical advisor"}
        card = _create_colleague(client, csrf, kind=kind, **opts)
        who = card["participant_id"]
    assert client.put(url, headers=headers(csrf), json=change(who)).status_code == 409
    assert _add_member(client, csrf, project_id=pid, participant_id=who).status_code == 201
    assert client.put(url, headers=headers(csrf), json=change(owner)).status_code == 409
    assert client.put(url, headers=headers(csrf), json=change(who, "a0")).status_code == 422
    assert client.put(url, headers={"X-CSRF-Token": csrf}, json=change(who)).status_code == 422
    assert client.put(url, json=change(who)).status_code == 403
    h = headers(csrf)
    result = client.put(url, headers=h, json=change(who))
    assert result.status_code == 200, result.text
    state = result.json()
    assert state["blockers"] == [] and state["effective_autonomy"] == "a2"
    assert state["advisor_version"] == 1 and state["policy_version"] == 2
    assert client.get(path).json()["project"]["management"] == state
    assert client.put(url, headers=h, json=change(who)).json() == state
    assert client.put(url, headers=h, json=change(None)).status_code == 409
    assert client.put(url, headers=headers(csrf), json=change(None)).status_code == 409
    assert client.put(path + "/lead", headers=h, json={
        "previous": owner, "candidate": who, "version": 1,
    }).status_code == 409
    assert client.delete(path + "/members/" + who, headers=h).status_code == 409
    assert _add_member(client, csrf, project_id=pid, participant_id=who, role="viewer").status_code == 409
    if kind != "human":
        assert _lifecycle(client, csrf, card["id"], "archive").status_code == 409
    with engine.connect() as conn:
        assert conn.scalar(text("select count(*) from project_policy")) == 2
        assert conn.scalar(text("select count(*) from audit_event where "
                                "action='project.management.configure' and result='allow'")) == 1
        assert conn.scalar(text("select count(*) from task")) == 0
        assert conn.scalar(text("select count(*) from outbox_event where "
                                "event_type='project.management_changed'")) == 1
    clear = dict(change(None, "a1"), advisor_version=1, policy_version=2)
    assert client.put(url, headers=headers(csrf), json=clear).json()["advisor_version"] == 2
    assert client.delete(path + "/members/" + who, headers=h).status_code == 200


def test_management_policy_and_revocation(client, engine):
    csrf, _ = _bootstrap(client)
    pid = _create_project(client, csrf)["id"]
    path = "/api/v1/projects/" + pid
    url = path + "/management/settings"
    who = _create_participant(client, csrf)
    _add_member(client, csrf, project_id=pid, participant_id=who)
    with engine.begin() as conn:
        conn.execute(text(
            "insert into project_policy (id, project_id, version, rules, merge_policy, created_by) "
            "select gen_random_uuid(), project_id, version+1, "
            "jsonb_set(rules, '{max_autonomy}', to_jsonb('a0'::text)), merge_policy, created_by "
            "from project_policy where version=1"
        ))
        conn.execute(text("update project set stopped=true"))
    assert not client.get(path + "/management/state").json()["can_configure"]
    assert client.put(url, headers=headers(csrf), json=change(who)).status_code == 409
    with engine.begin() as conn:
        conn.execute(text("update project set stopped=false"))
    h = headers(csrf)
    saved = client.put(url, headers=h, json=dict(change(who, "a3"), policy_version=2)).json()
    assert saved["mode"] == "a3" and saved["effective_autonomy"] == "a0"
    assert client.post(path + "/owner-transfer", headers=h, json={"participant_id": who}).status_code == 200
    assert client.put(url, headers=h, json=dict(change(who, "a3"), policy_version=2)).status_code == 403
    assert not client.get(path + "/management/state").json()["can_configure"]


def test_management_lead_change_and_archive(client):
    csrf, owner = _bootstrap(client)
    pid = _create_project(client, csrf)["id"]
    path = "/api/v1/projects/" + pid
    url = path + "/management/settings"
    who = _create_participant(client, csrf)
    _add_member(client, csrf, project_id=pid, participant_id=who)
    assert client.put(path + "/lead", headers=headers(csrf), json={
        "previous": owner, "candidate": who, "version": 1,
    }).status_code == 200
    stale = client.put(url, headers=headers(csrf), json=change(owner))
    assert stale.json()["reason_code"] == "stale_management_settings"
    assert client.post(path + "/archive", headers=headers(csrf),
                       json={"expected_version": 1}).status_code == 200
    state = client.get(path + "/management/state").json()
    assert "inactive_project" in state["blockers"] and not state["can_configure"]
    assert client.put(url, headers=headers(csrf), json=dict(change(owner), lead_version=2)).status_code == 409


def test_management_scope(client):
    from test_dog01_colleague_lifecycle_integration import _login, MEMBER_EMAIL, MEMBER_PASSWORD

    csrf, _ = _bootstrap(client)
    pid = _create_project(client, csrf)["id"]
    other = _create_project(client, csrf, slug="other")["id"]
    who = _create_participant(client, csrf)
    _add_member(client, csrf, project_id=other, participant_id=who)
    path = f"/api/v1/projects/{pid}/management"
    assert client.put(path + "/settings", headers=headers(csrf), json=change(who)).status_code == 409
    peer = _login(client, email=MEMBER_EMAIL, password=MEMBER_PASSWORD)
    assert client.get(path + "/state").status_code == 404
    assert client.put(path + "/settings", headers=headers(peer), json=change(None)).status_code == 404
    assert client.put(f"/api/v1/projects/{other}/management/settings",
                      headers=headers(peer), json=change(None)).status_code == 403


def test_concurrent_settings(client):
    csrf, _ = _bootstrap(client)
    pid = _create_project(client, csrf)["id"]
    url = "/api/v1/projects/" + pid + "/management/settings"
    who = _create_participant(client, csrf)
    _add_member(client, csrf, project_id=pid, participant_id=who)
    barrier = threading.Barrier(2)

    def send(mode):
        barrier.wait(timeout=10)
        return client.put(url, headers=headers(csrf), json=change(who, mode)).status_code

    with ThreadPoolExecutor(2) as pool:
        assert sorted(pool.map(send, ["a2", "a3"])) == [200, 409]


def test_team_matrix_applies_roles_memberships_and_permissions_atomically(client, engine):
    csrf, owner = _bootstrap(client)
    project = _create_project(client, csrf)
    path = "/api/v1/projects/" + project["id"]
    manager = _create_participant(client, csrf)
    advisor = _create_participant(client, csrf, handle="advisor", email="advisor@example.test")
    unavailable = _create_participant(client, csrf, handle="stopped", email="stopped@example.test")

    def get_team():
        members = client.get(path + "/members").json()["members"]
        return {row["participant_id"]: {"role": row["role"], "functions": row["functions"]} for row in members}

    before = get_team()
    state = client.get(path + "/management/state").json()
    body = {
        "expected": before,
        "members": {**before, manager: {"role": "member", "functions": ["architect", "coder"]},
                    advisor: {"role": "admin", "functions": ["reviewer"]}},
        "lead_id": manager, "advisor_id": advisor,
        **{key: state[key] for key in ("lead_version", "advisor_version", "policy_version")},
    }
    with engine.begin() as conn:
        conn.execute(text("update participant set stopped=true where id=:id"), {"id": unavailable})
    bad = {**body, "advisor_id": unavailable,
           "members": {**body["members"], unavailable: {"role": "member", "functions": []}}}
    assert client.put(path + "/team", headers=headers(csrf), json=bad).status_code == 409
    assert get_team() == before
    assert client.get(path + "/management/state").json() == state

    saved = client.put(path + "/team", headers=headers(csrf), json=body)
    assert saved.status_code == 200, saved.text
    assert get_team() == body["members"]
    current = client.get(path + "/management/state").json()
    assert (current["lead_id"], current["advisor_id"]) == (manager, advisor)
    assert client.get(path + "/management/channel").json()["lead_id"] == manager
    assert current["lead_version"] == state["lead_version"] + 1
    assert current["advisor_version"] == state["advisor_version"] + 1
    assert client.put(path + "/team", headers=headers(csrf), json=body).status_code == 409

    swapped = {**body, "expected": get_team(), "lead_id": advisor, "advisor_id": manager,
               **{key: current[key] for key in ("lead_version", "advisor_version", "policy_version")}}
    assert client.put(path + "/team", headers=headers(csrf), json=swapped).status_code == 200
    assert get_team()[manager]["functions"] == ["architect", "coder"]
    assert get_team()[owner]["role"] == "owner"



def test_project_member_models_use_current_revision_and_project_scope(client):
    from test_dog01_colleague_lifecycle_integration import _login, MEMBER_EMAIL, MEMBER_PASSWORD

    csrf, owner = _bootstrap(client)
    pid = _create_project(client, csrf)["id"]
    peer = _create_participant(client, csrf)
    provider = _create_provider(client, csrf)
    first = _create_config(client, csrf, provider["id"])
    internal = _create_colleague(
        client, csrf, kind="internal", handle="matrix-internal",
        config_id=first["id"], persona="Internal colleague",
    )
    external = _create_colleague(
        client, csrf, kind="external", handle="matrix-external",
        external_model="external/test-model",
    )
    new_config = client.post("/api/v1/model-configs", headers=headers(csrf), json={
        "provider_id": provider["id"], "model_id": "test/model-v2", "display_name": "A separate display name",
        "cost_input_per_1k": 0.0, "cost_output_per_1k": 0.0,
    })
    assert new_config.status_code == 201, new_config.text
    revision = client.post(
        f"/api/v1/colleagues/{internal['id']}/revisions", headers=headers(csrf), json={
            "model_config_id": new_config.json()["config"]["id"], "persona_text": "Updated colleague",
        },
    )
    assert revision.status_code == 201, revision.text

    path = f"/api/v1/projects/{pid}/members"
    for card in (internal, external):
        assert _add_member(
            client, csrf, project_id=pid, participant_id=card["participant_id"],
        ).status_code == 201
    assert _add_member(client, csrf, project_id=pid, participant_id=peer, role="viewer").status_code == 201
    _login(client, email=MEMBER_EMAIL, password=MEMBER_PASSWORD)
    response = client.get(path)
    assert response.status_code == 200, response.text
    models = {member["participant_id"]: member["model"] for member in response.json()["members"]}
    assert models == {
        owner: None, peer: None,
        internal["participant_id"]: {"name": "test/model-v2", "source": "configured"},
        external["participant_id"]: {"name": "external/test-model", "source": "declared"},
    }
    client.cookies.clear()
    assert client.get(path).status_code == 401
