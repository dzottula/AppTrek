"""Regression tests for the KNOW-01.2 concurrency completion (TZ KNOW-01.2).

Covers the state version (``row_version``) as the optimistic concurrency
control for content, metadata, links and status; the re-read after the
advisory lock; and the lock-protected existence check for uploads. The
concurrent scenarios run two real PostgreSQL sessions in separate threads,
barrier-synchronised, so the advisory lock actually serialises them
(TZ KNOW-01.2 §4: independent database sessions). Requires a real
PostgreSQL (``APPTREK_IT=1``).
"""

import pathlib
import threading
import uuid

import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select, text
from sqlalchemy.orm import sessionmaker

from app.config import Settings
from app.core.errors import DomainError
from app.main import create_app
from app.models.document import Document
from app.services import documents as service
from app.services.auth import utcnow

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
        app_secret_key="unit-test-secret-key-for-know012",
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
def engine(postgres_url: str):
    db_engine = create_engine(postgres_url)
    yield db_engine
    db_engine.dispose()


@pytest.fixture
def session_factory(engine):
    return sessionmaker(bind=engine, expire_on_commit=False)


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


def _upload_document(
    client: TestClient, csrf: str, project_id: str, content: str = "v1"
) -> dict:
    response = client.post(
        f"/api/v1/projects/{project_id}/documents",
        json={"key": "handbook.md", "title": "Handbook", "content": content},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 201, response.text
    return response.json()["document"]


def _detail(client: TestClient, document_id: str) -> dict:
    response = client.get(f"/api/v1/documents/{document_id}")
    assert response.status_code == 200, response.text
    return response.json()["document"]


def _load_document(db, document_id: str) -> Document:
    return db.execute(
        select(Document).where(Document.id == uuid.UUID(document_id))
    ).scalar_one()


def _run_two_threads(operation) -> list[tuple]:
    """Run ``operation(slot)`` in two barrier-synchronised threads."""

    barrier = threading.Barrier(2)
    results: list[tuple] = [None, None]

    def worker(slot: int):
        barrier.wait(timeout=10)
        results[slot] = operation(slot)

    threads = [
        threading.Thread(target=worker, args=(slot,)) for slot in (0, 1)
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)
        assert not thread.is_alive(), "concurrent worker did not finish"
    return results


# --- row_version инкрементируется при каждом фактическом изменении ------


def test_row_version_tracks_every_change(client, csrf_and_owner):
    csrf, _ = csrf_and_owner
    project = _create_project(client, csrf)
    document = _upload_document(client, csrf, project["id"])
    document_id = document["id"]

    assert document["row_version"] == 1
    assert document["latest"]["revision_number"] == 1

    # Metadata change: row_version moves without a new revision.
    response = client.patch(
        f"/api/v1/documents/{document_id}",
        json={"tags": ["one"], "expected_row_version": 1},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 200, response.text
    body = response.json()["document"]
    assert body["row_version"] == 2
    assert body["latest"]["revision_number"] == 1

    # Content change: revision and row_version both move.
    response = client.patch(
        f"/api/v1/documents/{document_id}",
        json={"content": "v2", "expected_row_version": 2},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 200, response.text
    body = response.json()["document"]
    assert body["row_version"] == 3
    assert body["latest"]["revision_number"] == 2

    # Status change: row_version moves without a new revision.
    response = client.post(
        f"/api/v1/documents/{document_id}/approve",
        json={"expected_row_version": 3},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 200, response.text
    body = response.json()["document"]
    assert body["row_version"] == 4
    assert body["status"] == "approved"
    assert body["latest"]["revision_number"] == 2

    # No-op content: neither the revision nor the state version moves.
    response = client.patch(
        f"/api/v1/documents/{document_id}",
        json={"content": "v2", "expected_row_version": 4},
        headers={"X-CSRF-Token": csrf},
    )
    assert response.status_code == 200, response.text
    assert response.json()["changed"] is False
    body = response.json()["document"]
    assert body["row_version"] == 4


def test_reimport_with_changed_import_metadata_bumps_row_version(
    client, csrf_and_owner, tmp_path
):
    """Repeated import with identical bytes but changed import metadata
    (import batch) still moves the document state (KNOW-01.2 leftover)."""

    csrf, _ = csrf_and_owner
    project = _create_project(client, csrf)
    path = tmp_path / "meta.md"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("# Meta note\n\nstable body", encoding="utf-8")

    def _import(import_batch: str) -> str:
        response = client.post(
            f"/api/v1/projects/{project['id']}/documents/import",
            json={
                "kind": "draft_tz",
                "import_batch": import_batch,
                "documents": [
                    {"key": "imported/meta.md", "source_path": str(path)}
                ],
            },
            headers={"X-CSRF-Token": csrf},
        )
        assert response.status_code == 200, response.text
        items = response.json()["documents"]
        assert len(items) == 1, items
        return items[0]["document_id"]

    document_id = _import("batch-a")
    first = _detail(client, document_id)
    assert first["row_version"] == 1
    assert first["latest"]["revision_number"] == 1
    assert first["import_batch"] == "batch-a"

    # Same bytes, different batch: no new revision, but the state moves.
    document_id = _import("batch-b")
    second = _detail(client, document_id)
    assert second["import_batch"] == "batch-b"
    assert second["latest"]["revision_number"] == 1
    assert second["row_version"] == 2

    # Fully identical re-import changes nothing at all.
    document_id = _import("batch-b")
    third = _detail(client, document_id)
    assert third["latest"]["revision_number"] == 1
    assert third["row_version"] == 2


# --- 1: два изменения метаданных с одинаковой исходной версией ----------


def test_concurrent_metadata_edits_with_same_row_version(
    client, csrf_and_owner, session_factory
):
    csrf, owner_id = csrf_and_owner
    project = _create_project(client, csrf)
    document = _upload_document(client, csrf, project["id"])
    document_id = document["id"]
    assert document["row_version"] == 1

    def edit(slot: int) -> tuple:
        tag = "alpha" if slot == 0 else "beta"
        with session_factory() as db:
            doc = _load_document(db, document_id)
            try:
                service.update_document(
                    db,
                    document=doc,
                    changes={"tags": [tag], "expected_row_version": 1},
                    actor_id=uuid.UUID(owner_id),
                    now=utcnow(),
                    max_bytes=1_000_000,
                )
                db.commit()
                return (200, None, tag)
            except DomainError as exc:
                db.rollback()
                return (exc.status_code, exc.reason_code, tag)

    results = _run_two_threads(edit)
    statuses = [result[0] for result in results]
    assert sorted(statuses) == [200, 409], results

    winner = next(result for result in results if result[0] == 200)
    loser = next(result for result in results if result[0] == 409)
    assert loser[1] == "document_conflict"

    final = _detail(client, document_id)
    assert final["row_version"] == 2
    assert final["tags"] == [winner[2]]
    assert final["latest"]["revision_number"] == 1


# --- 2: конкурентное утверждение и архивирование ------------------------


def test_concurrent_approve_and_archive(
    client, csrf_and_owner, session_factory
):
    csrf, owner_id = csrf_and_owner
    project = _create_project(client, csrf)
    document = _upload_document(client, csrf, project["id"])
    document_id = document["id"]

    def transition(slot: int) -> tuple:
        action = "approve" if slot == 0 else "archive"
        with session_factory() as db:
            doc = _load_document(db, document_id)
            try:
                if action == "approve":
                    service.approve_document(
                        db,
                        document=doc,
                        actor_id=uuid.UUID(owner_id),
                        now=utcnow(),
                        expected_row_version=1,
                    )
                else:
                    service.archive_document(
                        db,
                        document=doc,
                        actor_id=uuid.UUID(owner_id),
                        now=utcnow(),
                        expected_row_version=1,
                    )
                db.commit()
                return (200, None, action)
            except DomainError as exc:
                db.rollback()
                return (exc.status_code, exc.reason_code, action)

    results = _run_two_threads(transition)
    statuses = [result[0] for result in results]
    assert sorted(statuses) == [200, 409], results

    loser = next(result for result in results if result[0] == 409)
    assert loser[1] == "document_conflict"
    winner = next(result for result in results if result[0] == 200)

    final = _detail(client, document_id)
    expected_status = "approved" if winner[2] == "approve" else "archived"
    assert final["status"] == expected_status
    assert final["row_version"] == 2
    assert final["latest"]["revision_number"] == 1


# --- 3: конкурентное редактирование и утверждение -----------------------


def test_concurrent_content_edit_and_approve(
    client, csrf_and_owner, session_factory
):
    csrf, owner_id = csrf_and_owner
    project = _create_project(client, csrf)
    document = _upload_document(client, csrf, project["id"])
    document_id = document["id"]

    def operate(slot: int) -> tuple:
        action = "edit" if slot == 0 else "approve"
        with session_factory() as db:
            doc = _load_document(db, document_id)
            try:
                if action == "edit":
                    service.update_document(
                        db,
                        document=doc,
                        changes={"content": "v2", "expected_row_version": 1},
                        actor_id=uuid.UUID(owner_id),
                        now=utcnow(),
                        max_bytes=1_000_000,
                    )
                else:
                    service.approve_document(
                        db,
                        document=doc,
                        actor_id=uuid.UUID(owner_id),
                        now=utcnow(),
                        expected_row_version=1,
                    )
                db.commit()
                return (200, None, action)
            except DomainError as exc:
                db.rollback()
                return (exc.status_code, exc.reason_code, action)

    results = _run_two_threads(operate)
    statuses = [result[0] for result in results]
    assert sorted(statuses) == [200, 409], results

    loser = next(result for result in results if result[0] == 409)
    assert loser[1] == "document_conflict"
    winner = next(result for result in results if result[0] == 200)

    final = _detail(client, document_id)
    assert final["row_version"] == 2
    if winner[2] == "edit":
        # The edit won: the new revision exists and the document stays draft.
        assert final["status"] == "draft"
        assert final["latest"]["revision_number"] == 2
        assert final["content"] == "v2"
    else:
        # The approval won: the old content is approved and the edit lost.
        assert final["status"] == "approved"
        assert final["latest"]["revision_number"] == 1
        assert final["content"] == "v1"


# --- 4: одновременная загрузка документов с одинаковым ключом -----------


def test_concurrent_uploads_with_same_key(
    client, csrf_and_owner, session_factory
):
    csrf, owner_id = csrf_and_owner
    project = _create_project(client, csrf)

    def upload(slot: int) -> tuple:
        content = "from session one" if slot == 0 else "from session two"
        with session_factory() as db:
            try:
                service.upload(
                    db,
                    project_id=uuid.UUID(project["id"]),
                    key="race/doc.md",
                    title="Race",
                    content=content,
                    actor_id=uuid.UUID(owner_id),
                    now=utcnow(),
                    max_bytes=1_000_000,
                )
                db.commit()
                return (201, None, content)
            except DomainError as exc:
                db.rollback()
                return (exc.status_code, exc.reason_code, content)

    results = _run_two_threads(upload)
    statuses = [result[0] for result in results]
    assert sorted(statuses) == [201, 422], results

    loser = next(result for result in results if result[0] == 422)
    assert loser[1] == "expected_row_version_required"
    winner = next(result for result in results if result[0] == 201)

    with session_factory() as db:
        rows = db.execute(
            select(Document).where(
                Document.project_id == uuid.UUID(project["id"]),
                Document.key == "race/doc.md",
            )
        ).scalars().all()
    assert len(rows) == 1
    assert rows[0].row_version == 1

    documents = client.get(
        f"/api/v1/projects/{project['id']}/documents"
    ).json()["documents"]
    race = next(d for d in documents if d["key"] == "race/doc.md")
    assert race["content"] == winner[2]
    assert race["row_version"] == 1
