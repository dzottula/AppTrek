"""Chat attachments: upload, download rights, message binding, history.

Requires PostgreSQL (``APPTREK_IT=1``). Fixtures come from the colleague
runtime and dog01 integration modules, like in the neighbouring chat tests;
``settings`` is overridden here so payloads land in ``tmp_path`` instead of
``/data/attachments``.
"""

import base64
import hashlib
import json
import pathlib
import uuid
from datetime import timedelta

import pytest
from sqlalchemy import select

from app.config import Settings
from app.models.attachment import Attachment
from app.models.collab import Message
from app.models.project import Project
from app.services import attachments as attachments_service
from app.services import management_chat as chat_service
from app.services.auth import utcnow
from test_colleague_runtime_integration import (
    _clean_database, _login, app, client, csrf_and_owner, engine, session_factory,
)
from test_dog01_colleague_lifecycle_integration import (
    OWNER_EMAIL, OWNER_PASSWORD, _add_member, _create_participant, _create_project,
    _create_task,
)

pytestmark = pytest.mark.integration

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)
JPEG = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00\xff\xd9"
WEBP = b"RIFF\x18\x00\x00\x00WEBPVP8 \x0c\x00\x00\x00" + b"\x00" * 12
PUBLIC_KEYS = {"id", "filename", "mime", "kind", "size_bytes", "sha256", "text_chars"}
MEMBER_EMAIL = "member@example.com"
MEMBER_PASSWORD = "another long password"
LEAD_EMAIL = "lead.human@example.com"
LEAD_PASSWORD = "fourth long password"
ADVISOR_EMAIL = "advisor.human@example.com"
ADVISOR_PASSWORD = "fifth long password"
VIEWER_EMAIL = "viewer.human@example.com"
VIEWER_PASSWORD = "sixth long password"
OUTSIDER_EMAIL = "outsider2@example.com"
OUTSIDER_PASSWORD = "seventh long password"


@pytest.fixture
def settings(postgres_url: str, tmp_path) -> Settings:
    return Settings(
        database_url=postgres_url,
        app_secret_key="unit-test-secret-key-for-attachments",
        session_cookie_secure=False,
        trust_forwarded_for=True,
        argon2_time_cost=2,
        argon2_memory_cost=16384,
        argon2_parallelism=2,
        attachments_dir=str(tmp_path),
    )


def headers(csrf):
    return {"X-CSRF-Token": csrf, "Idempotency-Key": str(uuid.uuid4())}


def relogin_owner(client):
    return _login(client, email=OWNER_EMAIL, password=OWNER_PASSWORD)


def human_project(client, csrf, owner):
    """Project with a human lead, human advisor, viewer and an outsider.

    Human participants authenticate with sessions, so every access helper
    (owner/lead/advisor/viewer/outsider) can be exercised through the API.
    """
    project = _create_project(client, csrf)
    pid, path = project["id"], "/api/v1/projects/" + project["id"]
    lead_id = _create_participant(client, csrf, handle="leadhuman",
                                  email=LEAD_EMAIL, password=LEAD_PASSWORD)
    advisor_id = _create_participant(client, csrf, handle="advisorhuman",
                                     email=ADVISOR_EMAIL, password=ADVISOR_PASSWORD)
    viewer_id = _create_participant(client, csrf, handle="peeker",
                                    email=VIEWER_EMAIL, password=VIEWER_PASSWORD)
    assert _add_member(client, csrf, project_id=pid, participant_id=lead_id).status_code == 201
    assert _add_member(client, csrf, project_id=pid, participant_id=advisor_id).status_code == 201
    assert _add_member(client, csrf, project_id=pid, participant_id=viewer_id,
                       role="viewer").status_code == 201
    assert client.put(path + "/lead", headers=headers(csrf), json={
        "previous": owner, "candidate": lead_id, "version": 1,
    }).status_code == 200
    state = client.get(path + "/management/state").json()
    assert client.put(path + "/management/settings", headers=headers(csrf), json={
        "advisor_id": advisor_id, "advisor_version": state["advisor_version"],
        "lead_version": state["lead_version"], "policy_version": state["policy_version"],
        "mode": state["mode"],
    }).status_code == 200
    _create_participant(client, csrf, handle="outsider2",
                        email=OUTSIDER_EMAIL, password=OUTSIDER_PASSWORD)
    return {"pid": pid, "path": path, "lead_id": lead_id,
            "advisor_id": advisor_id, "viewer_id": viewer_id}


def staged_png(client, csrf, pid):
    response = client.post(f"/api/v1/projects/{pid}/attachments",
                           headers=headers(csrf), files={"file": ("photo.png", PNG, "image/png")})
    assert response.status_code == 201, response.text
    return response.json()


def staged_text(client, csrf, pid):
    response = client.post(f"/api/v1/projects/{pid}/attachments",
                           headers=headers(csrf),
                           files={"file": ("report one.txt", b"report body", "text/plain")})
    assert response.status_code == 201, response.text
    return response.json()


def strategy_send(client, channel, csrf, *, body="", attachment_ids=None, target="lead"):
    view = client.get(channel).json()
    return client.post(channel + "/messages", headers=headers(csrf), json={
        "body": body, "attachment_ids": attachment_ids or [], "target": target,
        "lead_version": view["lead_version"], "advisor_version": view["advisor_version"],
    })


def management_note(client, url, csrf, *, body="", attachment_ids=None, intent="note"):
    view = client.get(url).json()
    return client.post(url + "/messages", headers=headers(csrf), json={
        "body": body, "attachment_ids": attachment_ids or [], "intent": intent,
        "lead_version": view["lead_version"],
    })


def staged_rows(session_factory, pid):
    with session_factory() as db:
        rows = list(db.scalars(select(Attachment).where(Attachment.project_id == uuid.UUID(pid))))
        db.expunge_all()
    return rows


def test_upload_images_and_text_kinds(client, csrf_and_owner, settings, session_factory):
    csrf, owner = csrf_and_owner
    pid = _create_project(client, csrf)["id"]
    base = f"/api/v1/projects/{pid}/attachments"
    for name, data, mime in (("photo.png", PNG, "image/png"),
                             ("snap.jpg", JPEG, "image/jpeg"),
                             ("pic.webp", WEBP, "image/webp")):
        response = client.post(base, headers=headers(csrf), files={"file": (name, data, mime)})
        assert response.status_code == 201, response.text
        view = response.json()
        assert view["kind"] == "image" and view["mime"] == mime
        assert view["size_bytes"] == len(data)
        assert view["sha256"] == hashlib.sha256(data).hexdigest()
        assert view["text_chars"] is None
        assert set(view) == PUBLIC_KEYS
        stored = pathlib.Path(settings.attachments_dir) / pid / f"{view['id']}.bin"
        assert stored.read_bytes() == data
    for name, mime in (("notes.txt", "text/plain"), ("plan.md", "text/markdown"),
                       ("table.csv", "text/csv"), ("data.json", "application/json")):
        response = client.post(base, headers=headers(csrf),
                               files={"file": (name, f"{name} body".encode(), mime)})
        assert response.status_code == 201, response.text
        view = response.json()
        assert view["kind"] == "text" and view["mime"] == mime
        assert view["text_chars"] == len(f"{name} body")
        assert set(view) == PUBLIC_KEYS
        # The decoded text itself never leaves the server.
        assert f"{name} body" not in json.dumps(view)
    rows = {row.filename: row for row in staged_rows(session_factory, pid)}
    assert rows["notes.txt"].text_content == "notes.txt body"
    assert rows["data.json"].text_content == "data.json body"
    assert rows["photo.png"].text_content is None


def test_upload_rejections(client, csrf_and_owner):
    csrf, owner = csrf_and_owner
    project = _create_project(client, csrf)
    pid, path = project["id"], "/api/v1/projects/" + project["id"]
    viewer = _create_participant(client, csrf)
    assert _add_member(client, csrf, project_id=pid, participant_id=viewer,
                       role="viewer").status_code == 201
    _create_participant(client, csrf, handle="outsider", email="outsider@example.com",
                        password="third long password")
    viewer_csrf = _login(client, email=MEMBER_EMAIL, password=MEMBER_PASSWORD)
    assert client.post(path + "/attachments", headers=headers(viewer_csrf),
                       files={"file": ("v.png", PNG)}).status_code == 404
    outsider_csrf = _login(client, email="outsider@example.com", password="third long password")
    assert client.post(path + "/attachments", headers=headers(outsider_csrf),
                       files={"file": ("o.png", PNG)}).status_code == 404
    csrf = relogin_owner(client)
    pdf = client.post(path + "/attachments", headers=headers(csrf),
                      files={"file": ("doc.pdf", b"%PDF-1.4 fake")})
    assert pdf.status_code == 415 and pdf.json()["reason_code"] == "attachment_unsupported_type"
    bad_utf8 = client.post(path + "/attachments", headers=headers(csrf),
                           files={"file": ("bad.txt", b"\xff\xfe\xfa")})
    assert bad_utf8.status_code == 415 and bad_utf8.json()["reason_code"] == "attachment_unsupported_type"
    nul = client.post(path + "/attachments", headers=headers(csrf),
                      files={"file": ("nul.txt", b"hello\x00world")})
    assert nul.status_code == 415 and nul.json()["reason_code"] == "attachment_unsupported_type"
    big_image = client.post(path + "/attachments", headers=headers(csrf),
                            files={"file": ("big.png", PNG + b"\x00" * (5 * 1024 * 1024))})
    assert big_image.status_code == 413 and big_image.json()["reason_code"] == "attachment_too_large"
    big_text = client.post(path + "/attachments", headers=headers(csrf),
                           files={"file": ("big.txt", b"A" * (1024 * 1024 + 1))})
    assert big_text.status_code == 413 and big_text.json()["reason_code"] == "attachment_too_large"
    empty = client.post(path + "/attachments", headers=headers(csrf),
                        files={"file": ("empty.txt", b"")})
    assert empty.status_code == 400 and empty.json()["reason_code"] == "attachment_invalid"
    client.cookies.clear()
    assert client.post(path + "/attachments", files={"file": ("a.png", PNG)}).status_code == 401


def test_download_rules_and_headers(client, csrf_and_owner):
    csrf, owner = csrf_and_owner
    pid = _create_project(client, csrf)["id"]
    text_view = staged_text(client, csrf, pid)
    image_view = staged_png(client, csrf, pid)
    image_url = f"/api/v1/attachments/{image_view['id']}/content"
    text_url = f"/api/v1/attachments/{text_view['id']}/content"
    _create_participant(client, csrf, handle="outsider", email="outsider@example.com",
                        password="third long password")
    outsider_csrf = _login(client, email="outsider@example.com", password="third long password")
    assert client.get(image_url, headers=headers(outsider_csrf)).status_code == 404
    assert client.get(text_url, headers=headers(outsider_csrf)).status_code == 404
    csrf = relogin_owner(client)
    image = client.get(image_url)
    assert image.status_code == 200 and image.content == PNG
    assert image.headers["x-content-type-options"] == "nosniff"
    assert image.headers["cache-control"] == "private, max-age=300"
    assert image.headers["content-security-policy"] == "default-src 'none'"
    assert image.headers["content-type"].startswith("image/png")
    assert image.headers["content-disposition"].startswith("inline; filename*=UTF-8''")
    text = client.get(text_url)
    assert text.status_code == 200 and text.content == b"report body"
    assert text.headers["content-disposition"] == "attachment; filename*=UTF-8''report%20one.txt"
    assert text.headers["content-type"].startswith("text/plain")
    client.cookies.clear()
    assert client.get(image_url).status_code == 401


def test_strategy_message_binds_attachments_and_history(client, csrf_and_owner, session_factory):
    csrf, owner = csrf_and_owner
    pid = _create_project(client, csrf)["id"]
    channel = f"/api/v1/projects/{pid}/strategy/channel"
    image_view = staged_png(client, csrf, pid)
    text_view = staged_text(client, csrf, pid)
    sent = strategy_send(client, channel, csrf,
                         attachment_ids=[image_view["id"], text_view["id"]])
    assert sent.status_code == 201, sent.text
    card = sent.json()["message"]
    assert [item["id"] for item in card["attachments"]] == [image_view["id"], text_view["id"]]
    assert all(set(item) == PUBLIC_KEYS for item in card["attachments"])
    assert card["body"] == ""
    history = client.get(channel).json()
    assert len(history["messages"]) == 1
    assert [item["id"] for item in history["messages"][0]["attachments"]] == \
        [image_view["id"], text_view["id"]]
    assert all(set(item) == PUBLIC_KEYS for item in history["messages"][0]["attachments"])
    rows = {row.id for row in staged_rows(session_factory, pid)}
    assert rows == {uuid.UUID(image_view["id"]), uuid.UUID(text_view["id"])}


def test_bind_conflicts_rollback_and_empty_body(client, csrf_and_owner):
    csrf, owner = csrf_and_owner
    first = _create_project(client, csrf)
    other = _create_project(client, csrf, slug="beta")
    channel = f"/api/v1/projects/{first['id']}/strategy/channel"
    foreign_project = staged_png(client, csrf, other["id"])
    wrong_project = strategy_send(client, channel, csrf,
                                  attachment_ids=[foreign_project["id"]])
    assert wrong_project.status_code == 404
    assert wrong_project.json()["reason_code"] == "attachment_not_found"
    assert client.get(channel).json()["messages"] == []
    own = staged_png(client, csrf, first["id"])
    no_body = strategy_send(client, channel, csrf, body="", attachment_ids=[])
    assert no_body.status_code == 422
    with_attachment = strategy_send(client, channel, csrf, body="",
                                    attachment_ids=[own["id"]])
    assert with_attachment.status_code == 201, with_attachment.text
    rebound = strategy_send(client, channel, csrf, body="second",
                            attachment_ids=[own["id"]])
    assert rebound.status_code == 409 and rebound.json()["reason_code"] == "attachment_conflict"
    # The failed bind rolled the whole send back: only the first message stays.
    view = client.get(channel).json()
    assert [message["body"] for message in view["messages"]] == [""]


def test_management_chat_attachments_and_conflicts(client, csrf_and_owner):
    csrf, owner = csrf_and_owner
    project = _create_project(client, csrf)
    pid, path = project["id"], "/api/v1/projects/" + project["id"]
    peer = _create_participant(client, csrf)
    assert _add_member(client, csrf, project_id=pid, participant_id=peer).status_code == 201
    assert client.put(path + "/lead", headers=headers(csrf), json={
        "previous": owner, "candidate": peer, "version": 1,
    }).status_code == 200
    peer_csrf = _login(client, email=MEMBER_EMAIL, password=MEMBER_PASSWORD)
    lead_upload = client.post(path + "/attachments", headers=headers(peer_csrf),
                              files={"file": ("lead.txt", b"lead notes", "text/plain")})
    assert lead_upload.status_code == 201, lead_upload.text
    csrf = relogin_owner(client)
    url = path + "/management/channel"
    foreign_staged = management_note(client, url, csrf,
                                     attachment_ids=[lead_upload.json()["id"]])
    assert foreign_staged.status_code == 409
    assert foreign_staged.json()["reason_code"] == "attachment_conflict"
    assert client.get(url).json()["messages"] == []
    empty_forbidden = management_note(client, url, csrf)
    assert empty_forbidden.status_code == 422
    own = staged_png(client, csrf, pid)
    note = management_note(client, url, csrf, attachment_ids=[own["id"]])
    assert note.status_code == 201, note.text
    assert [item["id"] for item in note.json()["message"]["attachments"]] == [own["id"]]
    assert note.json()["message"]["attachments"][0]["kind"] == "image"
    rebound = management_note(client, url, csrf, body="again",
                              attachment_ids=[own["id"]])
    assert rebound.status_code == 409 and rebound.json()["reason_code"] == "attachment_conflict"
    request = management_note(client, url, csrf, body="check the schedule",
                              attachment_ids=[staged_png(client, csrf, pid)["id"]],
                              intent="request_reply")
    assert request.status_code == 201, request.text
    assert [item["id"] for item in request.json()["message"]["attachments"]]
    _login(client, email=MEMBER_EMAIL, password=MEMBER_PASSWORD)
    lead_view = client.get(url).json()
    bound = [message for message in lead_view["messages"] if message["body"] == ""][0]
    assert [item["id"] for item in bound["attachments"]] == [own["id"]]
    download = client.get(f"/api/v1/attachments/{own['id']}/content")
    assert download.status_code == 200 and download.content == PNG
    assert download.headers["content-disposition"].startswith("inline; filename*=UTF-8''")


def test_expired_staged_uploads_are_purged(client, csrf_and_owner, session_factory):
    csrf, owner = csrf_and_owner
    pid = _create_project(client, csrf)["id"]
    now = utcnow()
    with session_factory() as db:
        db.add(Attachment(project_id=uuid.UUID(pid), uploader_participant_id=uuid.UUID(owner),
                          filename="old.txt", mime="text/plain", kind="text",
                          size_bytes=3, sha256="a" * 64, text_content="abc",
                          created_at=now, expires_at=now - timedelta(hours=1)))
        db.add(Attachment(project_id=uuid.UUID(pid), uploader_participant_id=uuid.UUID(owner),
                          filename="fresh.txt", mime="text/plain", kind="text",
                          size_bytes=3, sha256="b" * 64, text_content="abc",
                          created_at=now, expires_at=now + timedelta(hours=1)))
        db.commit()
    staged_png(client, csrf, pid)
    names = {row.filename for row in staged_rows(session_factory, pid)}
    assert "old.txt" not in names
    assert {"fresh.txt", "photo.png"} <= names


def content_url(attachment_id):
    return f"/api/v1/attachments/{attachment_id}/content"


def test_strategy_attachment_access_matrix(client, csrf_and_owner):
    csrf, owner = csrf_and_owner
    setup = human_project(client, csrf, owner)
    pid, path = setup["pid"], setup["path"]
    csrf = relogin_owner(client)
    image = staged_png(client, csrf, pid)
    sent = strategy_send(client, path + "/strategy/channel", csrf,
                         body="Direction check.", attachment_ids=[image["id"]])
    assert sent.status_code == 201, sent.text
    url = content_url(image["id"])
    assert client.get(url).status_code == 200
    lead_csrf = _login(client, email=LEAD_EMAIL, password=LEAD_PASSWORD)
    assert client.get(url, headers=headers(lead_csrf)).status_code == 200
    advisor_csrf = _login(client, email=ADVISOR_EMAIL, password=ADVISOR_PASSWORD)
    assert client.get(url, headers=headers(advisor_csrf)).status_code == 200
    viewer_csrf = _login(client, email=VIEWER_EMAIL, password=VIEWER_PASSWORD)
    assert client.get(url, headers=headers(viewer_csrf)).status_code == 404
    outsider_csrf = _login(client, email=OUTSIDER_EMAIL, password=OUTSIDER_PASSWORD)
    assert client.get(url, headers=headers(outsider_csrf)).status_code == 404


def test_hidden_message_download_owner_only(client, csrf_and_owner, session_factory):
    csrf, owner = csrf_and_owner
    setup = human_project(client, csrf, owner)
    path = setup["path"]
    csrf = relogin_owner(client)
    image = staged_png(client, csrf, setup["pid"])
    sent = strategy_send(client, path + "/strategy/channel", csrf,
                         body="To be moderated.", attachment_ids=[image["id"]])
    assert sent.status_code == 201, sent.text
    url = content_url(image["id"])
    with session_factory() as db:
        message = db.get(Message, uuid.UUID(sent.json()["message"]["id"]))
        message.hidden_at = utcnow()
        db.commit()
    assert client.get(url).status_code == 200
    lead_csrf = _login(client, email=LEAD_EMAIL, password=LEAD_PASSWORD)
    assert client.get(url, headers=headers(lead_csrf)).status_code == 404
    advisor_csrf = _login(client, email=ADVISOR_EMAIL, password=ADVISOR_PASSWORD)
    assert client.get(url, headers=headers(advisor_csrf)).status_code == 404


def test_staged_attachment_download_rules(client, csrf_and_owner):
    csrf, owner = csrf_and_owner
    setup = human_project(client, csrf, owner)
    pid, path, lead_id = setup["pid"], setup["path"], setup["lead_id"]
    # The lead uploads a staged attachment while holding the lead seat.
    lead_csrf = _login(client, email=LEAD_EMAIL, password=LEAD_PASSWORD)
    staged = staged_text(client, lead_csrf, pid)
    url = content_url(staged["id"])
    assert client.get(url, headers=headers(lead_csrf)).status_code == 200
    csrf = relogin_owner(client)
    assert client.get(url).status_code == 404
    viewer_csrf = _login(client, email=VIEWER_EMAIL, password=VIEWER_PASSWORD)
    assert client.get(url, headers=headers(viewer_csrf)).status_code == 404
    outsider_csrf = _login(client, email=OUTSIDER_EMAIL, password=OUTSIDER_PASSWORD)
    assert client.get(url, headers=headers(outsider_csrf)).status_code == 404
    # The uploader is stripped of the lead role and is not the owner.
    csrf = relogin_owner(client)
    assert client.put(path + "/lead", headers=headers(csrf), json={
        "previous": lead_id, "candidate": owner, "version": 2,
    }).status_code == 200
    lead_csrf = _login(client, email=LEAD_EMAIL, password=LEAD_PASSWORD)
    assert client.get(url, headers=headers(lead_csrf)).status_code == 404
    # The uploader's membership is revoked entirely.
    csrf = relogin_owner(client)
    remove = client.delete(f"{path}/members/{lead_id}", headers=headers(csrf))
    assert remove.status_code == 200, remove.text
    lead_csrf = _login(client, email=LEAD_EMAIL, password=LEAD_PASSWORD)
    assert client.get(url, headers=headers(lead_csrf)).status_code == 404


def test_management_attachment_access_and_author_revocation(client, csrf_and_owner):
    csrf, owner = csrf_and_owner
    setup = human_project(client, csrf, owner)
    pid, path, lead_id = setup["pid"], setup["path"], setup["lead_id"]
    url = path + "/management/channel"
    # Owner note with an owner upload: owner and lead may read, advisor may not.
    csrf = relogin_owner(client)
    own_image = staged_png(client, csrf, pid)
    note = management_note(client, url, csrf, body="Owner note.",
                           attachment_ids=[own_image["id"]])
    assert note.status_code == 201, note.text
    own_url = content_url(own_image["id"])
    assert client.get(own_url).status_code == 200
    lead_csrf = _login(client, email=LEAD_EMAIL, password=LEAD_PASSWORD)
    assert client.get(own_url, headers=headers(lead_csrf)).status_code == 200
    advisor_csrf = _login(client, email=ADVISOR_EMAIL, password=ADVISOR_PASSWORD)
    assert client.get(own_url, headers=headers(advisor_csrf)).status_code == 404
    # A lead note bound to the lead's own upload keeps working while the
    # author holds the lead seat.
    lead_csrf = _login(client, email=LEAD_EMAIL, password=LEAD_PASSWORD)
    lead_image = staged_png(client, lead_csrf, pid)
    lead_note = management_note(client, url, lead_csrf, body="Lead note.",
                                attachment_ids=[lead_image["id"]])
    assert lead_note.status_code == 201, lead_note.text
    lead_url = content_url(lead_image["id"])
    assert client.get(lead_url, headers=headers(lead_csrf)).status_code == 200
    # After the author loses the lead seat and membership the same download
    # is refused; the owner still passes the management chat access check.
    csrf = relogin_owner(client)
    assert client.put(path + "/lead", headers=headers(csrf), json={
        "previous": lead_id, "candidate": owner, "version": 2,
    }).status_code == 200
    assert client.delete(f"{path}/members/{lead_id}",
                         headers=headers(csrf)).status_code == 200
    lead_csrf = _login(client, email=LEAD_EMAIL, password=LEAD_PASSWORD)
    assert client.get(lead_url, headers=headers(lead_csrf)).status_code == 404
    csrf = relogin_owner(client)
    assert client.get(lead_url).status_code == 200


def test_task_management_attachment_access(client, csrf_and_owner, session_factory):
    csrf, owner = csrf_and_owner
    setup = human_project(client, csrf, owner)
    pid, path = setup["pid"], setup["path"]
    task = _create_task(client, csrf, project_id=pid)
    channel = f"{path}/tasks/{task['id']}/management/channel"
    csrf = relogin_owner(client)
    image = staged_png(client, csrf, pid)
    view = client.get(channel).json()
    sent = client.post(channel + "/messages", headers=headers(csrf), json={
        "body": "Task discussion.", "attachment_ids": [image["id"]], "target": "lead",
        "lead_version": view["lead_version"], "advisor_version": view["advisor_version"],
    })
    assert sent.status_code == 201, sent.text
    url = content_url(image["id"])
    assert client.get(url).status_code == 200
    lead_csrf = _login(client, email=LEAD_EMAIL, password=LEAD_PASSWORD)
    assert client.get(url, headers=headers(lead_csrf)).status_code == 200
    advisor_csrf = _login(client, email=ADVISOR_EMAIL, password=ADVISOR_PASSWORD)
    assert client.get(url, headers=headers(advisor_csrf)).status_code == 404
    viewer_csrf = _login(client, email=VIEWER_EMAIL, password=VIEWER_PASSWORD)
    assert client.get(url, headers=headers(viewer_csrf)).status_code == 404
    outsider_csrf = _login(client, email=OUTSIDER_EMAIL, password=OUTSIDER_PASSWORD)
    assert client.get(url, headers=headers(outsider_csrf)).status_code == 404
    # A task_management discussion whose task belongs to another project is
    # always a plain 404, even for the owner.
    csrf = relogin_owner(client)
    other = _create_project(client, csrf, slug="beta")
    other_task = _create_task(client, csrf, project_id=other["id"])
    foreign = staged_png(client, csrf, pid)
    with session_factory() as db:
        project = db.get(Project, uuid.UUID(pid))
        thread = chat_service.open_channel(db, project, uuid.UUID(owner),
                                           kind=chat_service.TASK_MANAGEMENT_KIND,
                                           task_id=uuid.UUID(other_task["id"]))
        message = chat_service.append(db, thread, uuid.UUID(owner), "Cross-task note")
        attachments_service.bind(db, project_id=uuid.UUID(pid), message=message,
                                 attachment_ids=[uuid.UUID(foreign["id"])])
        db.commit()
    assert client.get(content_url(foreign["id"])).status_code == 404
