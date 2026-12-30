"""Project ideas through the public API on PostgreSQL (PRJ-01.6)."""

import uuid

import pytest
from fastapi.testclient import TestClient

from test_task_submissions_list_integration import (
    MEMBER_EMAIL, MEMBER_PASSWORD, _add_member, _bootstrap, _clean_database,
    _create_participant, _create_project, _create_task, _login, app, client, settings,
)

pytestmark = pytest.mark.integration
API = "/api/v1"


def test_idea_lifecycle_permissions_and_isolation(client, app):
    csrf, owner_id = _bootstrap(client)
    owner = {"X-CSRF-Token": csrf}
    alpha = _create_project(client, csrf)["id"]
    beta = _create_project(client, csrf, slug="beta")["id"]
    alpha_ideas = f"{API}/projects/{alpha}/ideas"
    key = f"idea-once-{uuid.uuid4()}"

    first = client.post(
        alpha_ideas, headers={**owner, "Idempotency-Key": key},
        json={"title": "Автоматический анализ проекта", "description": "Идея", "category": "Процесс"},
    )
    assert first.status_code == 201, first.text
    idea = first.json()["idea"]
    assert (idea["number"], idea["status"], idea["author_id"]) == (1, "new", owner_id)
    replay = client.post(
        alpha_ideas, headers={**owner, "Idempotency-Key": key},
        json={"title": "Автоматический анализ проекта", "description": "Идея", "category": "Процесс"},
    )
    assert replay.status_code == 201 and replay.json()["idea"]["id"] == idea["id"]
    second = client.post(alpha_ideas, headers=owner, json={"title": "Вторая идея"}).json()["idea"]
    assert second["number"] == 2

    # Другой проект: своя нумерация и изоляция идей.
    beta_list = client.get(f"{API}/projects/{beta}/ideas")
    assert beta_list.status_code == 200 and beta_list.json()["ideas"] == []
    beta_idea = client.post(f"{API}/projects/{beta}/ideas", headers=owner, json={"title": "Бета"}).json()["idea"]
    assert beta_idea["number"] == 1

    listed = client.get(alpha_ideas).json()
    assert [item["number"] for item in listed["ideas"]] == [2, 1]
    assert all(item["messages_count"] == 0 for item in listed["ideas"])

    member_id = _create_participant(client, csrf)
    _add_member(client, csrf, project_id=alpha, participant_id=member_id)
    with TestClient(app) as member:
        member_csrf = _login(member, email=MEMBER_EMAIL, password=MEMBER_PASSWORD)
        m = {"X-CSRF-Token": member_csrf}
        own = member.post(alpha_ideas, headers=m, json={"title": "Идея участника"})
        assert own.status_code == 201 and own.json()["idea"]["number"] == 3

        # Обсуждение: первый комментарий переводит идею в «Обсуждается».
        message = member.post(f"{API}/ideas/{idea['id']}/messages", headers=m, json={"body": "Поддерживаю"})
        assert message.status_code == 201, message.text
        detail = member.get(f"{API}/ideas/{idea['id']}").json()
        assert detail["idea"]["status"] == "discussing" and detail["idea"]["version"] == 2
        assert [item["body"] for item in detail["messages"]] == ["Поддерживаю"]
        assert detail["idea"]["messages_count"] == 1

        # Участник не может фиксировать решение рассмотрения.
        denied = member.post(
            f"{API}/ideas/{idea['id']}/decision", headers=m,
            json={"expected_version": 2, "status": "accepted"},
        )
        assert denied.status_code == 403

        # Чужой участник вне проекта не видит идеи.
        outsider_id = _create_participant(
            client, csrf, handle="outsider", email="outsider@example.test",
            password="another long password",
        )
        assert outsider_id
        with TestClient(app) as outsider:
            _login(outsider, email="outsider@example.test", password="another long password")
            assert outsider.get(alpha_ideas).status_code == 403
            assert outsider.get(f"{API}/ideas/{idea['id']}").status_code == 403

    # Решение: причина обязательна для архива, связь задачи — только для принятой.
    reason = client.post(
        f"{API}/ideas/{idea['id']}/decision", headers=owner,
        json={"expected_version": 2, "status": "rejected"},
    )
    assert reason.status_code == 422
    deferred = client.post(
        f"{API}/ideas/{idea['id']}/decision", headers=owner,
        json={"expected_version": 2, "status": "deferred", "note": "Вернуться после MVP"},
    )
    assert deferred.status_code == 200, deferred.text
    assert deferred.json()["idea"]["status"] == "deferred"
    assert deferred.json()["idea"]["decision_note"] == "Вернуться после MVP"

    task = _create_task(client, csrf, project_id=alpha, title="Задача по идее")
    foreign = _create_task(client, csrf, project_id=beta, title="Чужая задача")
    stale = client.post(
        f"{API}/ideas/{idea['id']}/decision", headers=owner,
        json={"expected_version": 2, "status": "accepted", "linked_task_id": task["id"]},
    )
    assert stale.status_code == 409
    cross = client.post(
        f"{API}/ideas/{idea['id']}/decision", headers=owner,
        json={"expected_version": 3, "status": "accepted", "linked_task_id": foreign["id"]},
    )
    assert cross.status_code == 409
    accepted = client.post(
        f"{API}/ideas/{idea['id']}/decision", headers=owner,
        json={"expected_version": 3, "status": "accepted", "note": "Берём в план",
              "linked_task_id": task["id"]},
    )
    assert accepted.status_code == 200, accepted.text
    decided = accepted.json()["idea"]
    assert (decided["status"], decided["linked_task_id"], decided["decided_by"]) == (
        "accepted", task["id"], owner_id,
    )
    # Связь сохраняется, пока идея принята; повторное решение возвращает идею в обсуждение.
    reopened = client.post(
        f"{API}/ideas/{idea['id']}/decision", headers=owner,
        json={"expected_version": 4, "status": "discussing"},
    )
    assert reopened.status_code == 200
    assert (reopened.json()["idea"]["status"], reopened.json()["idea"]["linked_task_id"]) == (
        "discussing", None,
    )

    # Редактирование: автор или владелец; версия проверяется.
    edited = client.patch(
        f"{API}/ideas/{idea['id']}", headers=owner,
        json={"expected_version": 5, "title": "Уточнённое название"},
    )
    assert edited.status_code == 200 and edited.json()["idea"]["title"] == "Уточнённое название"
    assert client.patch(
        f"{API}/ideas/{idea['id']}", headers=owner,
        json={"expected_version": 5, "title": "Устаревшая версия"},
    ).status_code == 409

    # Архивный проект не принимает новые идеи.
    version = client.get(f"{API}/projects/{alpha}").json()["project"]["version"]
    archived = client.post(f"{API}/projects/{alpha}/archive", headers=owner,
                           json={"expected_version": version})
    assert archived.status_code == 200, archived.text
    assert client.post(alpha_ideas, headers=owner, json={"title": "Поздно"}).status_code == 409
    _clean_database_done = True
    assert _clean_database_done


def test_edit_rules_and_decision_history(client, app):
    csrf, owner_id = _bootstrap(client)
    owner = {"X-CSRF-Token": csrf}
    alpha = _create_project(client, csrf)["id"]
    idea = client.post(
        f"{API}/projects/{alpha}/ideas", headers=owner,
        json={"title": "Исходная идея", "description": "Описание", "category": "Процесс"},
    ).json()["idea"]

    # title — обязательное поле: PATCH не может обнулить или очистить его.
    for payload in (
        {"expected_version": 1, "title": None},
        {"expected_version": 1, "title": "   "},
        {"expected_version": 1, "title": ""},
    ):
        invalid = client.patch(f"{API}/ideas/{idea['id']}", headers=owner, json=payload)
        assert invalid.status_code == 422, invalid.text

    # Необязательные поля очищать можно; версия растёт.
    cleared = client.patch(
        f"{API}/ideas/{idea['id']}", headers=owner,
        json={"expected_version": 1, "description": None, "category": None},
    )
    assert cleared.status_code == 200, cleared.text
    assert (cleared.json()["idea"]["title"], cleared.json()["idea"]["description"],
            cleared.json()["idea"]["category"]) == ("Исходная идея", None, None)

    detail = client.get(f"{API}/ideas/{idea['id']}").json()
    assert detail["decisions"] == []
    version = detail["idea"]["version"]

    # Решение «Принята» со связью задачи.
    task = _create_task(client, csrf, project_id=alpha, title="Задача по идее")
    accepted = client.post(
        f"{API}/ideas/{idea['id']}/decision", headers=owner,
        json={"expected_version": version, "status": "accepted", "note": "Берём в план",
              "linked_task_id": task["id"]},
    )
    assert accepted.status_code == 200, accepted.text
    version = accepted.json()["idea"]["version"]

    # Содержание принятой идеи защищено до явного возврата на рассмотрение.
    locked = client.patch(
        f"{API}/ideas/{idea['id']}", headers=owner,
        json={"expected_version": version, "title": "Меняем принятую идею"},
    )
    assert locked.status_code == 409 and locked.json()["reason_code"] == "idea_accepted_readonly"
    locked_description = client.patch(
        f"{API}/ideas/{idea['id']}", headers=owner,
        json={"expected_version": version, "description": "Новое описание"},
    )
    assert locked_description.status_code == 409

    detail = client.get(f"{API}/ideas/{idea['id']}").json()
    assert detail["idea"]["title"] == "Исходная идея"
    assert len(detail["decisions"]) == 1
    first = detail["decisions"][0]
    assert (first["status"], first["linked_task_id"], first["note"], first["decided_by"]) == (
        "accepted", task["id"], "Берём в план", owner_id,
    )
    assert first["decided_by_name"] == "Owner"

    # Явный возврат на рассмотрение: содержание снова редактируется,
    # предыдущее решение остаётся в истории.
    reopened = client.post(
        f"{API}/ideas/{idea['id']}/decision", headers=owner,
        json={"expected_version": version, "status": "discussing", "note": "Вернули на доработку"},
    )
    assert reopened.status_code == 200, reopened.text
    version = reopened.json()["idea"]["version"]
    detail = client.get(f"{API}/ideas/{idea['id']}").json()
    assert [item["status"] for item in detail["decisions"]] == ["accepted", "discussing"]
    assert (detail["decisions"][0]["linked_task_id"], detail["decisions"][0]["note"]) == (
        task["id"], "Берём в план",
    )
    assert detail["decisions"][1]["linked_task_id"] is None
    assert (detail["idea"]["linked_task_id"], detail["idea"]["status"]) == (None, "discussing")

    edited = client.patch(
        f"{API}/ideas/{idea['id']}", headers=owner,
        json={"expected_version": version, "title": "Уточнённая после возврата"},
    )
    assert edited.status_code == 200 and edited.json()["idea"]["title"] == "Уточнённая после возврата"
    # Правка не добавляет записей в историю решений.
    detail = client.get(f"{API}/ideas/{idea['id']}").json()
    assert [item["status"] for item in detail["decisions"]] == ["accepted", "discussing"]


def test_ideas_list_has_no_n_plus_one(client, app):
    from sqlalchemy import event

    csrf, _owner_id = _bootstrap(client)
    owner = {"X-CSRF-Token": csrf}
    alpha = _create_project(client, csrf)["id"]
    for number in range(6):
        created = client.post(
            f"{API}/projects/{alpha}/ideas", headers=owner,
            json={"title": f"Идея {number}"},
        )
        assert created.status_code == 201, created.text

    statements = []

    def capture(_conn, _cursor, statement, _parameters, _context, _executemany):
        statements.append(statement)

    event.listen(app.state.engine, "before_cursor_execute", capture)
    try:
        response = client.get(f"{API}/projects/{alpha}/ideas")
    finally:
        event.remove(app.state.engine, "before_cursor_execute", capture)

    assert response.status_code == 200
    assert len(response.json()["ideas"]) == 6
    # Запросы имён авторов (пакетный IN-запрос к participant); одиночный
    # запрос participant выше — это проверка сессии принципала.
    name_queries = [
        sql for sql in statements
        if "FROM participant" in sql and "participant.id IN" in sql
    ]
    message_queries = [sql for sql in statements if "FROM idea_message" in sql]
    # Число запросов не зависит от количества идей: авторы и счётчики
    # сообщений читаются пакетно, а не по запросу на идею.
    assert len(name_queries) == 1, statements
    assert len(message_queries) == 1, statements
