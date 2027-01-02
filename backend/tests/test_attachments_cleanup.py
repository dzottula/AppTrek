"""Attachment storage cleanup: expired staged rows, orphan files, CLI purge.

Requires PostgreSQL (``APPTREK_IT=1``). The storage root is a per-test
``tmp_path`` shared by the API (via the settings override) and by the CLI
under test (via ``ATTACHMENTS_DIR``), so rows created through the API and
files written on disk describe the same directory.
"""

import base64
import json
import pathlib
import uuid
from datetime import timedelta

import pytest

from app.cli import attachments as attachments_cli
from app.config import Settings
from app.models.attachment import Attachment
from app.services import attachments as attachments_service
from app.services.auth import utcnow
from test_attachments import content_url, staged_png, strategy_send
from test_colleague_runtime_integration import (
    _clean_database, app, client, csrf_and_owner, engine, session_factory,
)
from test_dog01_colleague_lifecycle_integration import _create_project

pytestmark = pytest.mark.integration

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)


@pytest.fixture
def settings(postgres_url: str, tmp_path) -> Settings:
    return Settings(
        database_url=postgres_url,
        app_secret_key="unit-test-secret-key-for-attachments-cleanup",
        session_cookie_secure=False,
        trust_forwarded_for=True,
        argon2_time_cost=2,
        argon2_memory_cost=16384,
        argon2_parallelism=2,
        attachments_dir=str(tmp_path),
    )


def write_file(settings, project_id, attachment_id, data=b"payload") -> pathlib.Path:
    directory = pathlib.Path(settings.attachments_dir) / str(project_id)
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / f"{attachment_id}.bin"
    target.write_bytes(data)
    return target


def staged_row(owner, pid, *, hours):
    now = utcnow()
    return Attachment(
        project_id=uuid.UUID(pid), uploader_participant_id=uuid.UUID(owner),
        filename="staged.txt", mime="text/plain", kind="text",
        size_bytes=3, sha256="c" * 64, text_content="abc",
        created_at=now, expires_at=now + timedelta(hours=hours),
    )


def test_purge_expired_all_keeps_live_and_bound(client, csrf_and_owner, settings,
                                                session_factory):
    csrf, owner = csrf_and_owner
    pid = _create_project(client, csrf)["id"]
    bound = staged_png(client, csrf, pid)
    sent = strategy_send(client, f"/api/v1/projects/{pid}/strategy/channel", csrf,
                         body="Keep this one.", attachment_ids=[bound["id"]])
    assert sent.status_code == 201, sent.text
    with session_factory() as db:
        expired = staged_row(owner, pid, hours=-1)
        db.add(expired)
        db.flush()
        expired_id = expired.id
        live = staged_row(owner, pid, hours=1)
        db.add(live)
        db.flush()
        live_id = live.id
        db.commit()
    expired_file = write_file(settings, pid, expired_id)
    live_file = write_file(settings, pid, live_id)
    with session_factory() as db:
        removed = attachments_service.purge_expired_all(db, settings)
        db.commit()
    assert removed == 1
    assert not expired_file.exists()
    assert live_file.exists()
    with session_factory() as db:
        assert db.get(Attachment, expired_id) is None
        assert db.get(Attachment, live_id) is not None
        assert db.get(Attachment, uuid.UUID(bound["id"])) is not None


def test_purge_expired_all_dry_run(client, csrf_and_owner, settings, session_factory):
    csrf, owner = csrf_and_owner
    pid = _create_project(client, csrf)["id"]
    with session_factory() as db:
        expired = staged_row(owner, pid, hours=-1)
        db.add(expired)
        db.flush()
        expired_id = expired.id
        db.commit()
    expired_file = write_file(settings, pid, expired_id)
    with session_factory() as db:
        assert attachments_service.purge_expired_all(db, settings, dry_run=True) == 1
        db.rollback()
    assert expired_file.exists()
    with session_factory() as db:
        assert db.get(Attachment, expired_id) is not None


def test_purge_orphan_files(client, csrf_and_owner, settings, session_factory):
    csrf, owner = csrf_and_owner
    pid = _create_project(client, csrf)["id"]
    kept = staged_png(client, csrf, pid)
    with session_factory() as db:
        rowless = staged_row(owner, pid, hours=1)
        db.add(rowless)
        db.flush()
        rowless_id = rowless.id
        db.commit()
    write_file(settings, pid, rowless_id)  # a row claims the file: never removed
    orphan_file = write_file(settings, pid, uuid.uuid4())
    project_dir = pathlib.Path(settings.attachments_dir) / pid
    foreign_files = [
        project_dir / "notes.txt",
        project_dir / "keep.bin",
        project_dir / f".{uuid.uuid4()}.tmp",
        pathlib.Path(settings.attachments_dir) / "stray.dat",
    ]
    for path in foreign_files:
        path.write_bytes(b"x")
    other_dir = pathlib.Path(settings.attachments_dir) / "not-a-project"
    other_dir.mkdir()
    (other_dir / "inner.bin").write_bytes(b"x")
    foreign = foreign_files + [other_dir]
    with session_factory() as db:
        result = attachments_service.purge_orphan_files(db, settings)
        db.rollback()
    assert result == {
        "orphans_removed": 1, "ignored_files": 5,
        "missing_files": 0, "dry_run": False,
    }
    assert not orphan_file.exists()
    assert all(path.exists() for path in foreign)
    with session_factory() as db:
        assert db.get(Attachment, uuid.UUID(kept["id"])) is not None
        assert db.get(Attachment, rowless_id) is not None


def test_purge_orphan_files_dry_run_and_missing(client, csrf_and_owner, settings,
                                                session_factory):
    csrf, owner = csrf_and_owner
    pid = _create_project(client, csrf)["id"]
    with session_factory() as db:
        rowless = staged_row(owner, pid, hours=1)
        db.add(rowless)
        db.flush()
        rowless_id = rowless.id
        db.commit()
    orphan_file = write_file(settings, pid, uuid.uuid4())
    with session_factory() as db:
        result = attachments_service.purge_orphan_files(db, settings, dry_run=True)
        db.rollback()
    assert result == {
        "orphans_removed": 1, "ignored_files": 0,
        "missing_files": 1, "dry_run": True,
    }
    assert orphan_file.exists()
    with session_factory() as db:
        live = attachments_service.purge_orphan_files(db, settings)
        db.commit()
    assert not orphan_file.exists()
    assert live["orphans_removed"] == 1 and live["missing_files"] == 1
    assert live["dry_run"] is False


def test_cli_purge_dry_run_then_live(client, csrf_and_owner, settings, session_factory,
                                     capsys, monkeypatch):
    monkeypatch.setenv("DATABASE_URL", settings.database_url)
    monkeypatch.setenv("ATTACHMENTS_DIR", settings.attachments_dir)
    csrf, owner = csrf_and_owner
    pid = _create_project(client, csrf)["id"]
    kept = staged_png(client, csrf, pid)
    with session_factory() as db:
        expired = staged_row(owner, pid, hours=-1)
        db.add(expired)
        db.flush()
        expired_id = expired.id
        rowless = staged_row(owner, pid, hours=1)
        db.add(rowless)
        db.flush()
        rowless_id = rowless.id
        db.commit()
    expired_file = write_file(settings, pid, expired_id)
    # The rowless row gets no file on purpose: it must be counted in
    # missing_files and kept by the purge.
    orphan_file = write_file(settings, pid, uuid.uuid4())
    foreign = pathlib.Path(settings.attachments_dir) / pid / "notes.txt"
    foreign.write_bytes(b"x")

    assert attachments_cli.main(["purge", "--dry-run"]) == attachments_cli.EXIT_OK
    dry = json.loads(capsys.readouterr().out)
    assert dry == {
        "expired_removed": 1, "orphans_removed": 1, "ignored_files": 1,
        "missing_files": 1, "dry_run": True,
    }
    assert expired_file.exists() and orphan_file.exists() and foreign.exists()
    with session_factory() as db:
        assert db.get(Attachment, expired_id) is not None

    assert attachments_cli.main(["purge"]) == attachments_cli.EXIT_OK
    live = json.loads(capsys.readouterr().out)
    assert live == {
        "expired_removed": 1, "orphans_removed": 1, "ignored_files": 1,
        "missing_files": 1, "dry_run": False,
    }
    assert not expired_file.exists() and not orphan_file.exists()
    assert foreign.exists()
    kept_file = pathlib.Path(settings.attachments_dir) / pid / f"{kept['id']}.bin"
    assert kept_file.exists()
    with session_factory() as db:
        assert db.get(Attachment, expired_id) is None
        assert db.get(Attachment, rowless_id) is not None
        assert db.get(Attachment, uuid.UUID(kept["id"])) is not None


def test_cli_purge_unknown_command():
    with pytest.raises(SystemExit) as exit_info:
        attachments_cli.main(["unknown"])
    assert exit_info.value.code == attachments_cli.EXIT_USAGE


def test_purged_staged_download_is_404(client, csrf_and_owner, settings, session_factory):
    """A purged staged attachment answers like any missing row: plain 404."""
    csrf, owner = csrf_and_owner
    pid = _create_project(client, csrf)["id"]
    staged = staged_png(client, csrf, pid)
    with session_factory() as db:
        row = db.get(Attachment, uuid.UUID(staged["id"]))
        row.expires_at = utcnow() - timedelta(hours=1)
        db.commit()
    with session_factory() as db:
        assert attachments_service.purge_expired_all(db, settings) == 1
        db.commit()
    assert client.get(content_url(staged["id"])).status_code == 404
