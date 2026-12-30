"""Exercise the project graph through its public API on PostgreSQL."""

import pytest
from fastapi.testclient import TestClient

from test_task_submissions_list_integration import (
    _add_member, _bootstrap, _clean_database, _create_participant, _create_project,
    _login, app, client, settings,
)

pytestmark = pytest.mark.integration
API = "/api/v1"


def test_structure_and_lifecycle_are_project_scoped(client, app):
    csrf, _ = _bootstrap(client)
    owner = {"X-CSRF-Token": csrf}
    alpha = _create_project(client, csrf)["id"]
    beta = _create_project(client, csrf, slug="beta")["id"]
    project = f"{API}/projects/{alpha}"

    def create(title, **structure):
        response = client.post(f"{project}/tasks", json={"title": title, **structure}, headers=owner)
        assert response.status_code == 201, response.text
        return response.json()["task"]

    def direction(code, headers=owner, **fields):
        response = client.post(f"{project}/directions", json={"code": code, "name": code, **fields}, headers=headers)
        assert response.status_code == 201, response.text
        return response.json()["direction"]

    def task_route(task, suffix):
        return f"{API}/tasks/{task['id']}/{suffix}"

    def move(task, direction_id, parent_id, **kwargs):
        return client.patch(task_route(task, "structure"), headers=owner, json={
            "expected_version": task["version"], "direction_id": direction_id,
            "parent_task_id": parent_id, **kwargs,
        })

    def link(task, target, kind, remove=False):
        return client.post(task_route(task, "links"), headers=owner, json={
            "expected_version": task["version"], "target_task_id": target["id"],
            "kind": kind, "remove": remove,
        })

    legacy = create("Existing task")
    headers = {**owner, "Idempotency-Key": "create-direction-once"}
    a = direction("UX", headers)
    assert direction("UX", headers)["id"] == a["id"]
    duplicate = client.post(f"{project}/directions", json={"code": "UX", "name": "Duplicate"}, headers=owner)
    assert duplicate.status_code == 409
    b = direction("PLAN", origin_task_id=legacy["id"])
    parent = create("Root", direction_id=a["id"])
    child = create("Child", direction_id=a["id"], parent_task_id=parent["id"])
    leaf = create("Leaf", direction_id=a["id"], parent_task_id=child["id"])
    follow = create("Follow-up", direction_id=b["id"], linked_task_id=legacy["id"], link_kind="continuation")
    for number in range(25):
        create(f"Synthetic task {number}", direction_id=b["id"])
    assert move(parent, a["id"], leaf["id"]).status_code == 409
    assert move(parent, b["id"], None).status_code == 409
    response = move(parent, b["id"], None, move_subtree=True)
    assert response.status_code == 200, response.text
    moved = response.json()["task"]
    assert (moved["id"], moved["number"], moved["state"], moved["team"]) == (
        parent["id"], parent["number"], parent["state"], parent["team"],
    )
    assert move(parent, a["id"], None).status_code == 409

    related = link(legacy, leaf, "related")
    assert related.status_code == 200, related.text
    snapshot = client.get(f"{project}/task-structure").json()
    assert len(snapshot["tasks"]) == 30
    rows = {item["id"]: item for item in snapshot["tasks"]}
    assert rows[legacy["id"]]["direction_id"] is None
    assert not rows[legacy["id"]]["blocked"]
    assert {edge["kind"] for edge in rows[legacy["id"]]["links"]} == {"continuation", "related"}
    assert rows[leaf["id"]]["parent_task_id"] == child["id"]
    assert rows[leaf["id"]]["direction_id"] == b["id"]

    legacy = related.json()["task"]
    dependency = link(legacy, follow, "dependency")
    assert dependency.status_code == 200, dependency.text
    assert link(follow, legacy, "dependency").status_code == 409
    assert client.get(task_route(legacy, "execution")).json()["state"] == "blocked"
    assert link(dependency.json()["task"], follow, "dependency", remove=True).status_code == 200
    assert client.get(task_route(legacy, "execution")).json()["state"] == "unassigned"

    other = client.post(f"{API}/projects/{beta}/tasks", json={"title": "Foreign task"}, headers=owner).json()["task"]
    assert link(follow, other, "related").status_code == 404
    assert move(follow, b["id"], other["id"]).status_code == 404
    member = _create_participant(client, csrf)
    _add_member(client, csrf, project_id=beta, participant_id=member)
    with TestClient(app) as outsider:
        _login(outsider, email="reviewer@example.com", password="another long password")
        assert outsider.get(f"{project}/task-structure").status_code == 403
        assert outsider.get(f"{project}/activity").status_code == 403
        assert outsider.get(task_route(legacy, "execution")).status_code == 404

    action = client.get(f"{project}/activity")
    assert action.status_code == 200, action.text
    events = action.json()["events"]
    assert len({event["id"] for event in events}) == len(events)
    assert {"task_created", "decomposed", "direction_created", "structure_changed"} <= {
        event["kind"] for event in events
    }
    assert all("details" not in event and event.get("task_id") != other["id"] for event in events)
