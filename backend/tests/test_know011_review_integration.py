"""Regression tests for the KNOW-01.1 review fixes (TZ KNOW-01.1).

Covers: an approval does not survive a content change (PATCH, re-upload,
import, restore); mandatory ``expected_row_version`` for every write including
metadata and alternative endpoints (upload/restore/approve/archive); storage
mode immutability (uploads cannot rewrite ``git_import`` documents and vice
versa). Requires a real PostgreSQL (``APPTREK_IT=1``).
"""

import pathlib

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
        app_secret_key="unit-test-secret-key-for-know011",
        session_cookie_secure=False,
        trust_forwarded_for=True,
        argon2_time_cost=2,
        argon2_memory_cost=16384,
        argon2_parallelism=2,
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


def _upload(
    client: TestClient,
    csrf: str,
    project_id: str,
    *,
    key: str = "handbook.md",
    title: str = "Handbook",
    content: str = "# Handbook\n\nBody",
    **fields,
) -> object:
    return client.post(
        f"/api/v1/projects/{project_id}/documents",
        json={"key": key, "title": title, "content": content, **fields},
        headers={"X-CSRF-Token": csrf},
    )


def _patch(
    client: TestClient, csrf: str, document_id: str, changes: dict
) -> object:
    return client.patch(
        f"/api/v1/documents/{document_id}",
        json=changes,
        headers={"X-CSRF-Token": csrf},
    )


def _approve(client: TestClient, csrf: str, document_id: str, expected: int) -> object:
    return client.post(
        f"/api/v1/documents/{document_id}/approve",
        json={"expected_row_version": expected},
        headers={"X-CSRF-Token": csrf},
    )


def _archive(client: TestClient, csrf: str, document_id: str, expected: int) -> object:
    return client.post(
        f"/api/v1/documents/{document_id}/archive",
        json={"expected_row_version": expected},
        headers={"X-CSRF-Token": csrf},
    )


def _restore(
    client: TestClient,
    csrf: str,
    document_id: str,
    revision_number: int,
    expected: int,
) -> object:
    return client.post(
        f"/api/v1/documents/{document_id}/revisions/{revision_number}/restore",
        json={"expected_row_version": expected},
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


# --- §1: содержательное изменение сбрасывает утверждение ----------------


def test_patch_content_reverts_approved_to_draft(client, csrf_and_owner):
    csrf, _ = csrf_and_owner
    project = _create_project(client, csrf)
    document = _upload(client, csrf, project["id"], content="v1").json()[
        "document"
    ]
    document_id = document["id"]
    assert _approve(client, csrf, document_id, 1).status_code == 200

    # The approval bumped the state version 1 -> 2; the content edit
    # reverts the approval and moves the state version to 3.
    response = _patch(
        client,
        csrf,
        document_id,
        {"content": "v2", "expected_row_version": 2},
    )
    assert response.status_code == 200, response.text
    body = response.json()["document"]
    assert body["status"] == "draft"
    assert body["latest"]["revision_number"] == 2
    assert body["row_version"] == 3

    # Re-approval is possible for the new revision.
    approved = _approve(client, csrf, document_id, 3)
    assert approved.status_code == 200, approved.text
    assert approved.json()["document"]["status"] == "approved"
    assert approved.json()["document"]["row_version"] == 4


def test_reupload_reverts_approved_to_draft_and_ignores_identical_bytes(
    client, csrf_and_owner
):
    csrf, _ = csrf_and_owner
    project = _create_project(client, csrf)
    document = _upload(client, csrf, project["id"], content="v1").json()[
        "document"
    ]
    document_id = document["id"]
    assert _approve(client, csrf, document_id, 1).status_code == 200

    # A content change through re-upload reverts the approval. The approval
    # bumped the state version 1 -> 2.
    response = _upload(
        client,
        csrf,
        project["id"],
        key="handbook.md",
        title="Handbook",
        content="v2",
        expected_row_version=2,
    )
    assert response.status_code == 201, response.text
    body = response.json()
    assert body["changed"] is True
    assert body["document"]["status"] == "draft"
    assert body["document"]["latest"]["revision_number"] == 2
    assert body["document"]["row_version"] == 3

    assert _approve(client, csrf, document_id, 3).status_code == 200

    # Identical bytes are no revision: the approval stands.
    response = _upload(
        client,
        csrf,
        project["id"],
        key="handbook.md",
        title="Handbook",
        content="v2",
        expected_row_version=4,
    )
    assert response.status_code == 201, response.text
    body = response.json()
    assert body["changed"] is False
    assert body["document"]["status"] == "approved"
    assert body["document"]["row_version"] == 4


def test_import_reverts_approved_git_import_to_draft(
    client, csrf_and_owner, tmp_path
):
    csrf, _ = csrf_and_owner
    project = _create_project(client, csrf)
    document_id = _import_note(client, csrf, project["id"], tmp_path)
    assert _approve(client, csrf, document_id, 1).status_code == 200

    # The repository source changed: the re-import rewrites the content.
    document_id = _import_note(
        client,
        csrf,
        project["id"],
        tmp_path,
        content="# Imported note\n\nchanged body",
    )
    body = _detail(client, document_id)
    assert body["status"] == "draft"
    assert body["latest"]["revision_number"] == 2
    assert body["row_version"] == 3

    assert _approve(client, csrf, document_id, 3).status_code == 200


def test_restore_reverts_approved_to_draft(client, csrf_and_owner):
    csrf, _ = csrf_and_owner
    project = _create_project(client, csrf)
    document = _upload(client, csrf, project["id"], content="v1").json()[
        "document"
    ]
    document_id = document["id"]
    _patch(client, csrf, document_id, {"content": "v2", "expected_row_version": 1})
    # Content edit moved the state version to 2, the approval to 3.
    assert _approve(client, csrf, document_id, 2).status_code == 200

    response = _restore(client, csrf, document_id, 1, 3)
    assert response.status_code == 200, response.text
    body = response.json()["document"]
    assert body["status"] == "draft"
    assert body["latest"]["revision_number"] == 3
    assert body["content"] == "v1"
    assert body["row_version"] == 4

    assert _approve(client, csrf, document_id, 4).status_code == 200


def test_metadata_edit_keeps_approval(client, csrf_and_owner):
    """Metadata is not content: tags may change without re-approval."""

    csrf, _ = csrf_and_owner
    project = _create_project(client, csrf)
    document = _upload(client, csrf, project["id"], content="v1").json()[
        "document"
    ]
    document_id = document["id"]
    assert _approve(client, csrf, document_id, 1).status_code == 200

    # Metadata is not content: tags may change without re-approval, but the
    # state version still moves (1 -> 2 by approval, 2 -> 3 by the edit).
    response = _patch(
        client,
        csrf,
        document_id,
        {"tags": ["updated"], "expected_row_version": 2},
    )
    assert response.status_code == 200, response.text
    body = response.json()["document"]
    assert body["status"] == "approved"
    assert body["tags"] == ["updated"]
    assert body["latest"]["revision_number"] == 1
    assert body["row_version"] == 3


# --- §2: обязательный контроль версии для всех операций -----------------


def test_patch_requires_expected_row_version(client, csrf_and_owner):
    csrf, _ = csrf_and_owner
    project = _create_project(client, csrf)
    document = _upload(client, csrf, project["id"]).json()["document"]
    document_id = document["id"]

    # Missing guard → schema rejection.
    response = _patch(client, csrf, document_id, {"title": "No guard"})
    assert response.status_code == 422, response.text

    # Stale guard → conflict.
    response = _patch(
        client,
        csrf,
        document_id,
        {"content": "stale", "expected_row_version": 2},
    )
    assert response.status_code == 409, response.text
    assert response.json()["reason_code"] == "document_conflict"

    # Current guard → accepted.
    response = _patch(
        client,
        csrf,
        document_id,
        {"title": "Guarded", "expected_row_version": 1},
    )
    assert response.status_code == 200, response.text
    assert response.json()["document"]["title"] == "Guarded"


def test_reupload_of_existing_document_requires_expected_row_version(
    client, csrf_and_owner
):
    csrf, _ = csrf_and_owner
    project = _create_project(client, csrf)
    document = _upload(client, csrf, project["id"]).json()["document"]
    document_id = document["id"]

    response = _upload(
        client, csrf, project["id"], key="handbook.md", title="Handbook", content="v2"
    )
    assert response.status_code == 422, response.text
    assert response.json()["reason_code"] == "expected_row_version_required"

    response = _upload(
        client,
        csrf,
        project["id"],
        key="handbook.md",
        title="Handbook",
        content="v2",
        expected_row_version=3,
    )
    assert response.status_code == 409, response.text
    assert response.json()["reason_code"] == "document_conflict"

    response = _upload(
        client,
        csrf,
        project["id"],
        key="handbook.md",
        title="Handbook",
        content="v2",
        expected_row_version=1,
    )
    assert response.status_code == 201, response.text
    assert response.json()["changed"] is True
    assert _detail(client, document_id)["latest"]["revision_number"] == 2


def test_restore_requires_expected_row_version(client, csrf_and_owner):
    csrf, _ = csrf_and_owner
    project = _create_project(client, csrf)
    document = _upload(client, csrf, project["id"]).json()["document"]
    document_id = document["id"]

    response = client.post(
        f"/api/v1/documents/{document_id}/revisions/1/restore",
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 422, response.text

    response = _restore(client, csrf, document_id, 1, 2)
    assert response.status_code == 409, response.text
    assert response.json()["reason_code"] == "document_conflict"


def test_approve_and_archive_require_expected_row_version(client, csrf_and_owner):
    csrf, _ = csrf_and_owner
    project = _create_project(client, csrf)
    document = _upload(client, csrf, project["id"], content="v1").json()[
        "document"
    ]
    document_id = document["id"]

    # Missing body field → schema rejection.
    response = client.post(
        f"/api/v1/documents/{document_id}/approve",
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 422, response.text

    # Stale guard → conflict before any transition.
    _patch(client, csrf, document_id, {"content": "v2", "expected_row_version": 1})
    response = _approve(client, csrf, document_id, 1)
    assert response.status_code == 409, response.text
    assert response.json()["reason_code"] == "document_conflict"

    assert _approve(client, csrf, document_id, 2).status_code == 200
    # A stale guard on the second approval loses to the conflict check...
    response = _approve(client, csrf, document_id, 2)
    assert response.status_code == 409, response.text
    assert response.json()["reason_code"] == "document_conflict"
    # ...an up-to-date guard reaches the transition check.
    response = _approve(client, csrf, document_id, 3)
    assert response.status_code == 409, response.text
    assert response.json()["reason_code"] == "invalid_document_transition"

    assert _archive(client, csrf, document_id, 3).status_code == 200
    response = _archive(client, csrf, document_id, 3)
    assert response.status_code == 409, response.text
    assert response.json()["reason_code"] == "document_conflict"
    response = _archive(client, csrf, document_id, 4)
    assert response.status_code == 409, response.text
    assert response.json()["reason_code"] == "invalid_document_transition"


# --- §3: согласованность статусов при последовательных операциях --------


def test_status_operations_stay_consistent(client, csrf_and_owner):
    csrf, _ = csrf_and_owner
    project = _create_project(client, csrf)
    document = _upload(client, csrf, project["id"], content="v1").json()[
        "document"
    ]
    document_id = document["id"]

    # Approve → content edit reverts to draft → re-approve → archive.
    assert _approve(client, csrf, document_id, 1).status_code == 200
    response = _patch(
        client, csrf, document_id, {"content": "v2", "expected_row_version": 2}
    )
    assert response.json()["document"]["status"] == "draft"
    assert _approve(client, csrf, document_id, 3).status_code == 200
    assert _archive(client, csrf, document_id, 4).status_code == 200

    body = _detail(client, document_id)
    assert body["status"] == "archived"
    assert body["latest"]["revision_number"] == 2
    assert body["row_version"] == 5


# --- §4: режим хранения неизменяем (upload/import не обходят друг друга) --


def test_upload_cannot_modify_git_import_document(
    client, csrf_and_owner, tmp_path
):
    csrf, _ = csrf_and_owner
    project = _create_project(client, csrf)
    document_id = _import_note(client, csrf, project["id"], tmp_path)

    response = _upload(
        client,
        csrf,
        project["id"],
        key="imported/note.md",
        title="Overwrite",
        content="manual overwrite",
        expected_row_version=1,
    )
    assert response.status_code == 422, response.text
    assert response.json()["reason_code"] == "git_import_content_read_only"
    body = _detail(client, document_id)
    assert body["title"] == "Imported note"
    assert body["latest"]["revision_number"] == 1


def test_import_cannot_modify_uploaded_document(client, csrf_and_owner, tmp_path):
    csrf, _ = csrf_and_owner
    project = _create_project(client, csrf)
    document = _upload(client, csrf, project["id"], key="TZ-04.md").json()[
        "document"
    ]
    document_id = document["id"]

    path = tmp_path / "import.md"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("# Imported over an upload\n\nmust not happen", encoding="utf-8")
    response = client.post(
        f"/api/v1/projects/{project['id']}/documents/import",
        json={
            "kind": "draft_tz",
            "documents": [{"key": "TZ-04.md", "source_path": str(path)}],
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 422, response.text
    assert response.json()["reason_code"] == "document_source_mismatch"

    body = _detail(client, document_id)
    assert body["source_kind"] == "upload"
    assert body["content"] == "# Handbook\n\nBody"
    assert body["latest"]["revision_number"] == 1
    assert body["latest"]["source"] == "upload"
