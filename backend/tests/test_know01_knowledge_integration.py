"""Integration tests for the KNOW-01 knowledge foundation (ТЗ KNOW-01).

Requires a real PostgreSQL (``APPTREK_IT=1``). No model provider and no Git
repository are involved: the knowledge subsystem must work without either
(acceptance criterion 11).
"""

import pathlib
import uuid

import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text

from app.config import Settings
from app.main import create_app

BACKEND_DIR = pathlib.Path(__file__).resolve().parents[1]

pytestmark = pytest.mark.integration

OWNER_EMAIL = "owner@example.com"
OWNER_PASSWORD = "correct horse battery staple"
OWNER_HANDLE = "owner"

INVITEE_EMAIL = "invitee@example.com"
INVITEE_PASSWORD = "invitee long password"


@pytest.fixture(autouse=True)
def _clean_database(postgres_url: str):
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    command.upgrade(config, "head")
    engine = create_engine(postgres_url)
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "TRUNCATE TABLE "
                    "idempotency_key, job, outbox_event, audit_event, "
                    "login_attempt, login_challenge, totp_backup_code, "
                    "api_token, session, invitation, membership, "
                    "human_account, ai_profile, task_vote, decision, proposal, "
                    "message_revision, message, discussion, instance_settings, "
                    "task_event, evidence, approval, review, submission, run, "
                    "assignment, spec_revision, task, project_policy, "
                    "repository_metadata, model_budget, model_run, "
                    "colleague_tool_call, context_manifest, task_proposal, "
                    "colleague_run, document_link, document_revision, document, "
                    "colleague_revision, colleague, model_config, "
                    "model_provider, participant, project "
                    "RESTART IDENTITY CASCADE"
                )
            )
    finally:
        engine.dispose()
    yield


@pytest.fixture
def settings(postgres_url: str, tmp_path: pathlib.Path) -> Settings:
    return Settings(
        database_url=postgres_url,
        app_secret_key="unit-test-secret-key-for-know01",
        session_cookie_secure=False,
        trust_forwarded_for=True,
        argon2_time_cost=2,
        argon2_memory_cost=16384,
        argon2_parallelism=2,
        # Import roots point at a plain temporary directory: no Git required.
        apptrek_docs_path=str(tmp_path),
    )


@pytest.fixture
def app(settings: Settings):
    return create_app(settings)


@pytest.fixture
def client(app):
    with TestClient(app) as test_client:
        yield test_client


@pytest.fixture
def engine(postgres_url: str):
    db_engine = create_engine(postgres_url)
    yield db_engine
    db_engine.dispose()


@pytest.fixture
def csrf_and_owner(client):
    return _bootstrap(client)


def _bootstrap(client: TestClient) -> tuple[str, str]:
    response = client.post(
        "/api/v1/auth/bootstrap",
        json={
            "handle": OWNER_HANDLE,
            "display_name": "Owner",
            "email": OWNER_EMAIL,
            "password": OWNER_PASSWORD,
        },
    )
    assert response.status_code == 201, response.text
    owner_id = response.json()["participant"]["id"]
    return _login(client, OWNER_EMAIL, OWNER_PASSWORD), owner_id


def _login(client: TestClient, email: str, password: str) -> str:
    response = client.post(
        "/api/v1/auth/login", json={"email": email, "password": password}
    )
    assert response.status_code == 200, response.text
    return response.json()["csrf_token"]


def _create_project(client: TestClient, csrf: str, slug: str = "alpha") -> dict:
    response = client.post(
        "/api/v1/projects",
        json={"slug": slug, "name": slug.title()},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["project"]


def _invite(
    client: TestClient,
    csrf: str,
    project_id: str,
    *,
    email: str = INVITEE_EMAIL,
    role: str = "member",
) -> dict:
    response = client.post(
        "/api/v1/invitations",
        json={"email": email, "project_id": project_id, "role": role},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()


def _accept_invitation(client: TestClient, token: str) -> str:
    response = client.post(
        f"/api/v1/invitations/{token}/accept",
        json={
            "email": INVITEE_EMAIL,
            "handle": "invitee",
            "display_name": "Invitee",
            "password": INVITEE_PASSWORD,
        },
    )
    assert response.status_code == 200, response.text
    return response.json()["participant"]["id"]


def _upload(
    client: TestClient,
    csrf: str,
    project_id: str,
    *,
    key: str = "handbook.md",
    title: str = "Handbook",
    content: str = "# Handbook\n\nBody",
    **fields,
) -> dict:
    response = client.post(
        f"/api/v1/projects/{project_id}/documents",
        json={"key": key, "title": title, "content": content, **fields},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["document"]


def _patch(
    client: TestClient, csrf: str, document_id: str, changes: dict
) -> object:
    return client.patch(
        f"/api/v1/documents/{document_id}",
        json=changes,
        headers={"X-CSRF-Token": csrf},
    )


def _detail(client: TestClient, document_id: str) -> dict:
    response = client.get(f"/api/v1/documents/{document_id}")
    assert response.status_code == 200, response.text
    return response.json()["document"]


def _import_note(
    client: TestClient,
    csrf: str,
    project_id: str,
    tmp_path: pathlib.Path,
    *,
    name: str = "note.md",
    content: str = "# Imported note\n\nimported body",
    key: str = "imported/note.md",
) -> str:
    path = tmp_path / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    response = client.post(
        f"/api/v1/projects/{project_id}/documents/import",
        json={
            "kind": "draft_tz",
            "documents": [{"key": key, "source_path": str(path)}],
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 200, response.text
    items = response.json()["documents"]
    assert len(items) == 1, items
    return items[0]["document_id"]


# --- 1. Создание и импорт Markdown-документов --------------------------


def test_upload_sets_catalog_fields(client, csrf_and_owner):
    csrf, _ = csrf_and_owner
    project = _create_project(client, csrf)
    document = _upload(
        client,
        csrf,
        project["id"],
        category="reference",
        summary="Основной справочник",
        tags=["handbook", "v1"],
    )
    assert document["category"] == "reference"
    assert document["status"] == "draft"
    assert document["summary"] == "Основной справочник"
    assert document["tags"] == ["handbook", "v1"]
    assert document["latest"]["revision_number"] == 1
    assert document["created_at"]
    assert document["updated_at"]
    assert document["source_kind"] == "upload"


def test_import_markdown_gets_default_catalog_state(
    client, csrf_and_owner, tmp_path
):
    csrf, _ = csrf_and_owner
    project = _create_project(client, csrf)
    document_id = _import_note(client, csrf, project["id"], tmp_path)
    document = _detail(client, document_id)
    assert document["source_kind"] == "git_import"
    assert document["category"] == "main"
    assert document["status"] == "draft"
    assert document["tags"] == []
    assert document["content"].startswith("# Imported note")


# --- 2. Редактирование с сохранением предыдущих версий -----------------


def test_edit_content_appends_revision_and_keeps_history(client, csrf_and_owner):
    csrf, _ = csrf_and_owner
    project = _create_project(client, csrf)
    document = _upload(client, csrf, project["id"], content="version 1")
    document_id = document["id"]

    response = _patch(
        client,
        csrf,
        document_id,
        {"content": "version 2", "expected_row_version": 1},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["changed"] is True
    assert body["document"]["latest"]["revision_number"] == 2

    revisions = client.get(
        f"/api/v1/documents/{document_id}/revisions"
    ).json()["revisions"]
    assert [r["revision_number"] for r in revisions] == [2, 1]

    first = client.get(
        f"/api/v1/documents/{document_id}/revisions/1"
    ).json()["revision"]
    assert first["content"] == "version 1"
    second = client.get(
        f"/api/v1/documents/{document_id}/revisions/2"
    ).json()["revision"]
    assert second["content"] == "version 2"

    # Identical bytes are a no-op; the guard still proves a fresh view.
    response = _patch(
        client, csrf, document_id, {"content": "version 2", "expected_row_version": 2}
    )
    assert response.status_code == 200, response.text
    assert response.json()["changed"] is False
    assert response.json()["document"]["latest"]["revision_number"] == 2


# --- 8. Защита от конфликтующих изменений ------------------------------


def test_conflicting_edit_is_rejected(client, csrf_and_owner):
    csrf, _ = csrf_and_owner
    project = _create_project(client, csrf)
    document = _upload(client, csrf, project["id"], content="v1")
    document_id = document["id"]
    _patch(client, csrf, document_id, {"content": "v2", "expected_row_version": 1})

    response = _patch(
        client,
        csrf,
        document_id,
        {"content": "parallel edit", "expected_row_version": 1},
    )
    assert response.status_code == 409, response.text
    assert response.json()["reason_code"] == "document_conflict"

    response = _patch(
        client,
        csrf,
        document_id,
        {"content": "sequential edit", "expected_row_version": 2},
    )
    assert response.status_code == 200, response.text
    assert response.json()["changed"] is True


# --- 3. Восстановление предыдущей версии -------------------------------


def test_restore_creates_new_revision_and_keeps_history(client, csrf_and_owner):
    csrf, _ = csrf_and_owner
    project = _create_project(client, csrf)
    document = _upload(client, csrf, project["id"], content="v1")
    document_id = document["id"]
    _patch(client, csrf, document_id, {"content": "v2", "expected_row_version": 1})
    _patch(client, csrf, document_id, {"content": "v3", "expected_row_version": 2})

    response = client.post(
        f"/api/v1/documents/{document_id}/revisions/1/restore",
        json={"expected_row_version": 3},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["revision"]["revision_number"] == 4
    assert body["revision"]["content"] == "v1"
    assert body["revision"]["source"] == "restore"
    assert body["document"]["content"] == "v1"

    numbers = [
        r["revision_number"]
        for r in client.get(
            f"/api/v1/documents/{document_id}/revisions"
        ).json()["revisions"]
    ]
    assert numbers == [4, 3, 2, 1]

    missing = client.post(
        f"/api/v1/documents/{document_id}/revisions/99/restore",
        json={"expected_row_version": 4},
        headers={"X-CSRF-Token": csrf},
    )
    assert missing.status_code == 404, missing.text
    assert missing.json()["reason_code"] == "revision_not_found"

    stale = client.post(
        f"/api/v1/documents/{document_id}/revisions/2/restore",
        json={"expected_row_version": 2},
        headers={"X-CSRF-Token": csrf},
    )
    assert stale.status_code == 409, stale.text


# --- 4. Изменение категорий, статусов, тегов и связей ------------------


def test_metadata_patch_and_link_management(client, csrf_and_owner):
    csrf, _ = csrf_and_owner
    project = _create_project(client, csrf)
    document = _upload(client, csrf, project["id"], key="a.md")
    target = _upload(client, csrf, project["id"], key="b.md")
    other = _upload(client, csrf, project["id"], key="c.md")
    document_id = document["id"]
    target_id = target["id"]
    other_id = other["id"]
    # Every successful metadata edit bumps row_version (KNOW-01.2).
    rv = 1

    response = _patch(
        client,
        csrf,
        document_id,
        {
            "title": "Architecture",
            "category": "decision",
            "summary": "Gateway decisions",
            "tags": ["net", "gateway"],
            "links": [target_id],
            "expected_row_version": rv,
        },
    )
    rv += 1
    assert response.status_code == 200, response.text
    body = response.json()["document"]
    assert body["row_version"] == rv
    assert body["title"] == "Architecture"
    assert body["category"] == "decision"
    assert body["summary"] == "Gateway decisions"
    assert body["tags"] == ["net", "gateway"]
    assert len(body["links"]) == 1
    assert body["links"][0]["to_document_id"] == target_id
    assert body["links"][0]["created_at"]

    # Replacement semantics: the full desired set is stored. Links are
    # returned ordered by (created_at, to_document_id), not payload order.
    rv += 1
    body = _patch(
        client,
        csrf,
        document_id,
        {"links": [target_id, other_id], "expected_row_version": rv - 1},
    ).json()["document"]
    assert body["row_version"] == rv
    assert sorted(link["to_document_id"] for link in body["links"]) == sorted(
        [target_id, other_id]
    )

    # Duplicates collapse into a single link.
    rv += 1
    body = _patch(
        client,
        csrf,
        document_id,
        {"links": [other_id, other_id], "expected_row_version": rv - 1},
    ).json()["document"]
    assert body["row_version"] == rv
    assert [link["to_document_id"] for link in body["links"]] == [other_id]

    # Clearing the set entirely is allowed.
    rv += 1
    body = _patch(
        client,
        csrf,
        document_id,
        {"links": [], "expected_row_version": rv - 1},
    ).json()["document"]
    assert body["row_version"] == rv
    assert body["links"] == []

    # Rejected edits do not consume the state version.
    assert (
        _patch(
            client,
            csrf,
            document_id,
            {"links": [document_id], "expected_row_version": rv},
        ).status_code
        == 422
    )
    assert (
        _patch(
            client,
            csrf,
            document_id,
            {"links": [str(uuid.uuid4())], "expected_row_version": rv},
        ).status_code
        == 422
    )
    assert (
        _patch(
            client,
            csrf,
            document_id,
            {"category": "unknown_category", "expected_row_version": rv},
        ).status_code
        == 422
    )
    assert _patch(
        client, csrf, document_id, {"title": None, "expected_row_version": rv}
    ).status_code == 422
    # Explicit null clears only the summary.
    rv += 1
    body = _patch(
        client,
        csrf,
        document_id,
        {"summary": None, "expected_row_version": rv - 1},
    ).json()["document"]
    assert body["row_version"] == rv
    assert body["summary"] is None

    # A link target from another project is rejected the same way.
    project_b = _create_project(client, csrf, slug="beta")
    foreign = _upload(client, csrf, project_b["id"], key="foreign.md")
    assert (
        _patch(
            client,
            csrf,
            document_id,
            {"links": [foreign["id"]], "expected_row_version": rv},
        ).status_code
        == 422
    )


# --- Статусы: утверждение и архивирование (критерии 4 и 7) --------------


def test_approval_requires_privileged_role_and_records_audit(
    client, app, csrf_and_owner, engine
):
    csrf, _ = csrf_and_owner
    project = _create_project(client, csrf)
    document = _upload(client, csrf, project["id"])
    document_id = document["id"]

    # A plain member may edit the document but not approve it.
    invitation = _invite(client, csrf, project["id"], role="member")
    with TestClient(app) as invitee_client:
        _accept_invitation(invitee_client, invitation["token"])
        invitee_csrf = _login(invitee_client, INVITEE_EMAIL, INVITEE_PASSWORD)
        assert (
            _patch(
                invitee_client,
                invitee_csrf,
                document_id,
                {"summary": "edited by member", "expected_row_version": 1},
            ).status_code
            == 200
        )
        denied = invitee_client.post(
            f"/api/v1/documents/{document_id}/approve",
            json={"expected_row_version": 1},
            headers={"X-CSRF-Token": invitee_csrf},
        )
        assert denied.status_code == 403, denied.text
        assert denied.json()["reason_code"] == "document_approve_forbidden"
        archived = invitee_client.post(
            f"/api/v1/documents/{document_id}/archive",
            json={"expected_row_version": 1},
            headers={"X-CSRF-Token": invitee_csrf},
        )
        assert archived.status_code == 403, archived.text

    # A viewer cannot even edit (write access is denied).
    viewer_invitation = _invite(
        client,
        csrf,
        project["id"],
        email="viewer@example.com",
        role="viewer",
    )
    with TestClient(app) as viewer_client:
        response = viewer_client.post(
            f"/api/v1/invitations/{viewer_invitation['token']}/accept",
            json={
                "email": "viewer@example.com",
                "handle": "viewer",
                "display_name": "Viewer",
                "password": "viewer long password",
            },
        )
        assert response.status_code == 200, response.text
        viewer_csrf = _login(viewer_client, "viewer@example.com", "viewer long password")
        assert (
            _patch(
                viewer_client,
                viewer_csrf,
                document_id,
                {"title": "x", "expected_row_version": 1},
            ).status_code
            == 404
        )

    # The owner approves and archives; each transition is audited once.
    # The member's metadata edit bumped the state version to 2.
    approved = client.post(
        f"/api/v1/documents/{document_id}/approve",
        json={"expected_row_version": 2},
        headers={"X-CSRF-Token": csrf},
    )
    assert approved.status_code == 200, approved.text
    assert approved.json()["document"]["status"] == "approved"
    assert approved.json()["document"]["row_version"] == 3
    # A stale guard loses to the conflict check...
    again = client.post(
        f"/api/v1/documents/{document_id}/approve",
        json={"expected_row_version": 2},
        headers={"X-CSRF-Token": csrf},
    )
    assert again.status_code == 409, again.text
    assert again.json()["reason_code"] == "document_conflict"
    # ...and an up-to-date guard reaches the transition check.
    again = client.post(
        f"/api/v1/documents/{document_id}/approve",
        json={"expected_row_version": 3},
        headers={"X-CSRF-Token": csrf},
    )
    assert again.status_code == 409, again.text
    assert again.json()["reason_code"] == "invalid_document_transition"

    archived = client.post(
        f"/api/v1/documents/{document_id}/archive",
        json={"expected_row_version": 3},
        headers={"X-CSRF-Token": csrf},
    )
    assert archived.status_code == 200, archived.text
    assert archived.json()["document"]["status"] == "archived"
    assert archived.json()["document"]["row_version"] == 4
    again = client.post(
        f"/api/v1/documents/{document_id}/archive",
        json={"expected_row_version": 3},
        headers={"X-CSRF-Token": csrf},
    )
    assert again.status_code == 409, again.text
    assert again.json()["reason_code"] == "document_conflict"
    again = client.post(
        f"/api/v1/documents/{document_id}/archive",
        json={"expected_row_version": 4},
        headers={"X-CSRF-Token": csrf},
    )
    assert again.status_code == 409, again.text
    assert again.json()["reason_code"] == "invalid_document_transition"
    # Archived documents stay readable and keep their history.
    assert _detail(client, document_id)["status"] == "archived"

    with engine.connect() as connection:
        actions = connection.execute(
            text(
                "SELECT action FROM audit_event "
                "WHERE target_type = 'document' AND target_id = :id "
                "ORDER BY action"
            ),
            {"id": document_id},
        ).scalars().all()
    assert actions == [
        "document.approve",
        "document.archive",
        "document.update",
        "document.upload",
    ]


# --- 6. Изоляция проектов ----------------------------------------------


def test_cross_project_isolation(client, app, csrf_and_owner):
    csrf, _ = csrf_and_owner
    project_a = _create_project(client, csrf, slug="alpha")
    project_b = _create_project(client, csrf, slug="beta")
    document = _upload(client, csrf, project_a["id"], key="secret.md")
    document_id = document["id"]

    invitation = _invite(client, csrf, project_b["id"], role="member")
    with TestClient(app) as invitee_client:
        _accept_invitation(invitee_client, invitation["token"])
        invitee_csrf = _login(invitee_client, INVITEE_EMAIL, INVITEE_PASSWORD)

        listing = invitee_client.get(
            f"/api/v1/projects/{project_a['id']}/documents"
        )
        assert listing.status_code == 404, listing.text
        detail = invitee_client.get(f"/api/v1/documents/{document_id}")
        assert detail.status_code == 404, detail.text
        revision = invitee_client.get(
            f"/api/v1/documents/{document_id}/revisions/1"
        )
        assert revision.status_code == 404, revision.text
        edit = _patch(
            invitee_client, invitee_csrf, document_id, {"title": "x", "expected_row_version": 1}
        )
        assert edit.status_code == 404, edit.text
        approve = invitee_client.post(
            f"/api/v1/documents/{document_id}/approve",
            json={"expected_row_version": 1},
            headers={"X-CSRF-Token": invitee_csrf},
        )
        assert approve.status_code == 404, approve.text

    # The owner keeps full access to their own project document.
    assert _detail(client, document_id)["key"] == "secret.md"


# --- 5. Поиск и фильтрация ----------------------------------------------


def test_search_title_summary_content_and_filters(client, csrf_and_owner):
    csrf, _ = csrf_and_owner
    project = _create_project(client, csrf)
    gateway = _upload(
        client,
        csrf,
        project["id"],
        key="gateway.md",
        title="Архитектура шлюза",
        content="Gateway internals and routes",
        category="decision",
        tags=["net"],
    )
    reference = _upload(
        client,
        csrf,
        project["id"],
        key="reference.md",
        title="Справочник API",
        content="plain body",
        summary="всё о шлюзе",
        category="reference",
        tags=["api"],
    )
    misc = _upload(
        client,
        csrf,
        project["id"],
        key="misc.md",
        title="Записи",
        content="unrelated text",
        tags=["net", "misc"],
    )
    client.post(
        f"/api/v1/documents/{reference['id']}/approve",
        json={"expected_row_version": 1},
        headers={"X-CSRF-Token": csrf},
    )

    base = f"/api/v1/projects/{project['id']}/documents"

    found = client.get(base, params={"query": "шлюз"}).json()["documents"]
    assert {d["key"] for d in found} == {"gateway.md", "reference.md"}

    found = client.get(base, params={"query": "Gateway internals"}).json()[
        "documents"
    ]
    assert {d["key"] for d in found} == {"gateway.md"}

    found = client.get(base, params={"category": "decision"}).json()["documents"]
    assert {d["key"] for d in found} == {"gateway.md"}

    found = client.get(base, params={"status": "approved"}).json()["documents"]
    assert {d["key"] for d in found} == {"reference.md"}

    found = client.get(base, params={"tag": "net"}).json()["documents"]
    assert {d["key"] for d in found} == {"gateway.md", "misc.md"}

    found = client.get(base, params=[("tag", "net"), ("tag", "misc")]).json()[
        "documents"
    ]
    assert {d["key"] for d in found} == {"misc.md"}

    found = client.get(
        base, params={"query": "несуществующий-термин"}
    ).json()["documents"]
    assert found == []

    found = client.get(
        base, params={"category": "decision", "status": "approved"}
    ).json()["documents"]
    assert found == []

    # LIKE wildcards are matched literally: ``_`` is an underscore, not a
    # single-character wildcard, so the ``axb`` trap document does not match.
    _upload(
        client,
        csrf,
        project["id"],
        key="special.md",
        title="Percent",
        content="magic a_b and 100% token",
    )
    _upload(
        client,
        csrf,
        project["id"],
        key="trap.md",
        title="Trap",
        content="magic axb token",
    )
    found = client.get(base, params={"query": "a_b"}).json()["documents"]
    assert {d["key"] for d in found} == {"special.md"}
    found = client.get(base, params={"query": "axb"}).json()["documents"]
    assert {d["key"] for d in found} == {"trap.md"}
    found = client.get(base, params={"query": "100%"}).json()["documents"]
    assert {d["key"] for d in found} == {"special.md"}

    invalid = client.get(base, params={"category": "unknown"})
    assert invalid.status_code == 422, invalid.text
    invalid = client.get(base, params={"status": "unknown"})
    assert invalid.status_code == 422, invalid.text


# --- Содержимое импортированных документов не редактируется вручную ----


def test_git_import_content_is_read_only(client, csrf_and_owner, tmp_path):
    csrf, _ = csrf_and_owner
    project = _create_project(client, csrf)
    document_id = _import_note(client, csrf, project["id"], tmp_path)

    response = _patch(
        client,
        csrf,
        document_id,
        {"content": "manual overwrite", "expected_row_version": 1},
    )
    assert response.status_code == 422, response.text
    assert response.json()["reason_code"] == "git_import_content_read_only"

    restored = client.post(
        f"/api/v1/documents/{document_id}/revisions/1/restore",
        json={"expected_row_version": 1},
        headers={"X-CSRF-Token": csrf},
    )
    assert restored.status_code == 422, restored.text

    # Metadata remains editable; the repository source owns the content.
    response = _patch(
        client, csrf, document_id, {"category": "concept", "expected_row_version": 1}
    )
    assert response.status_code == 200, response.text
    assert response.json()["document"]["category"] == "concept"


# --- 9. Сохранение данных после перезапуска приложения -----------------


def test_data_survives_application_restart(client, app, csrf_and_owner):
    csrf, _ = csrf_and_owner
    project = _create_project(client, csrf)
    document = _upload(
        client,
        csrf,
        project["id"],
        category="concept",
        summary="Persistent note",
        tags=["keep"],
        content="restart-safe content",
    )
    _patch(
        client, csrf, document["id"], {"content": "edited content", "expected_row_version": 1}
    )

    with TestClient(app) as restarted:
        restarted_csrf = _login(restarted, OWNER_EMAIL, OWNER_PASSWORD)
        restored_document = _detail(restarted, document["id"])
        assert restored_document["content"] == "edited content"
        assert restored_document["category"] == "concept"
        assert restored_document["summary"] == "Persistent note"
        assert restored_document["tags"] == ["keep"]
        assert restored_document["latest"]["revision_number"] == 2
        response = restarted.post(
            f"/api/v1/documents/{document['id']}/approve",
            json={"expected_row_version": 2},
            headers={"X-CSRF-Token": restarted_csrf},
        )
        assert response.status_code == 200, response.text


# --- 10. Корректность и идемпотентность миграций ------------------------


def test_migrations_are_idempotent_and_reversible(postgres_url):
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    command.upgrade(config, "head")
    command.upgrade(config, "head")

    def relation_exists(engine, relation: str) -> bool:
        with engine.connect() as connection:
            return connection.execute(
                text("SELECT to_regclass(:relation) IS NOT NULL"),
                {"relation": f"public.{relation}"},
            ).scalar()

    def column_names(engine, table: str) -> set[str]:
        with engine.connect() as connection:
            rows = connection.execute(
                text(
                    "SELECT column_name FROM information_schema.columns "
                    "WHERE table_name = :table"
                ),
                {"table": table},
            )
            return {row[0] for row in rows}

    engine = create_engine(postgres_url)
    try:
        assert {
            "category",
            "status",
            "summary",
            "tags",
            "updated_at",
            "row_version",
        } <= column_names(engine, "document")
        assert relation_exists(engine, "document_link")
    finally:
        engine.dispose()

    command.downgrade(config, "0018_one_system_secretary")
    engine = create_engine(postgres_url)
    try:
        document_columns = column_names(engine, "document")
        assert not {
            "category",
            "status",
            "summary",
            "tags",
            "updated_at",
            "row_version",
        } & document_columns
        assert not relation_exists(engine, "document_link")
    finally:
        engine.dispose()

    # The second upgrade must succeed on the downgraded schema as well.
    command.upgrade(config, "head")
    engine = create_engine(postgres_url)
    try:
        with engine.connect() as connection:
            connection.execute(
                text(
                    "SELECT category, status, summary, tags, updated_at "
                    "FROM document LIMIT 0"
                )
            )
        assert relation_exists(engine, "document_link")
    finally:
        engine.dispose()


# --- 11. Подсистема работает без ИИ-модели и без Git -------------------


def test_knowledge_works_without_model_and_git(client, csrf_and_owner):
    csrf, _ = csrf_and_owner
    project = _create_project(client, csrf)
    # Only plain uploads and patches; no provider, config, colleague, run or
    # Git repository is created anywhere in this test.
    document = _upload(client, csrf, project["id"], content="simple")
    response = _patch(
        client,
        csrf,
        document["id"],
        {"category": "concept", "tags": ["solo"], "expected_row_version": 1},
    )
    assert response.status_code == 200, response.text
    listing = client.get(
        f"/api/v1/projects/{project['id']}/documents", params={"tag": "solo"}
    )
    assert [d["key"] for d in listing.json()["documents"]] == ["handbook.md"]
