"""Project documents: uploads and repository imports.

Content is addressed by document ``key`` inside a project. Every change appends
an immutable ``document_revision``; re-importing identical bytes is a no-op so a
scheduled import does not create noise. Import is restricted to the configured
roots (default ``docs``) and only ``*.md`` files are
considered: the gateway only reads tool output, it never executes a file.
"""

from __future__ import annotations

import hashlib
import re
import uuid
from datetime import datetime
from pathlib import Path

from sqlalchemy import func, select, text
from sqlalchemy.orm import Session

from app.config import Settings
from app.core.errors import DomainError
from app.models.document import Document, DocumentRevision

KEY_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$")
_HEADING = re.compile(r"^#\s+(.+?)\s*$", re.MULTILINE)


def sha256_of(content: str) -> str:
    return hashlib.sha256(content.encode("utf-8")).hexdigest()


def _too_large(limit: int) -> DomainError:
    return DomainError(
        status_code=413,
        reason_code="document_too_large",
        message=f"document body exceeds the {limit} byte limit",
    )


def _invalid_key() -> DomainError:
    return DomainError(
        status_code=422,
        reason_code="invalid_document_key",
        message="document key must be a relative path without '..'",
    )


def _unknown_dependency(key: str) -> DomainError:
    return DomainError(
        status_code=422,
        reason_code="unknown_dependency",
        message=f"document dependency '{key}' does not exist in this project",
    )


def _duplicate_key(key: str) -> DomainError:
    return DomainError(
        status_code=422,
        reason_code="duplicate_document_key",
        message=f"document key '{key}' appears more than once in the batch",
    )


def _invalid_source_path(source_path: str) -> DomainError:
    return DomainError(
        status_code=422,
        reason_code="invalid_source_path",
        message=(
            f"source path '{source_path}' is not a readable Markdown file "
            "inside the configured import roots"
        ),
    )


def _sha256_mismatch(key: str) -> DomainError:
    return DomainError(
        status_code=422,
        reason_code="sha256_mismatch",
        message=f"document '{key}' content does not match the supplied sha256",
    )


def _draft_batch_required() -> DomainError:
    return DomainError(
        status_code=422,
        reason_code="draft_batch_required",
        message="draft_tz import requires an explicit documents batch",
    )


def default_import_roots(settings: Settings) -> list[Path]:
    """Return the allowed import roots, resolved and existing."""

    if settings.apptrek_docs_path:
        roots = [
            Path(part.strip()).expanduser()
            for part in re.split(r"[;,]", settings.apptrek_docs_path)
            if part.strip()
        ]
    else:
        repo_root = Path(__file__).resolve().parents[3]
        roots = [repo_root / "docs"]
    resolved: list[Path] = []
    for root in roots:
        try:
            candidate = root.resolve()
        except OSError:
            continue
        if candidate.is_dir():
            resolved.append(candidate)
    return resolved


def _normalize_key(key: str) -> str:
    value = (key or "").strip().lstrip("/")
    if not value or not KEY_PATTERN.match(value) or ".." in value.split("/"):
        raise _invalid_key()
    return value


def _lock_key(db: Session, project_id: uuid.UUID, key: str) -> None:
    db.execute(
        text("SELECT pg_advisory_xact_lock(hashtext(:key))"),
        {"key": f"document:{project_id}:{key}"},
    )


def get_document(db: Session, document_id: uuid.UUID) -> Document | None:
    return db.get(Document, document_id)


def get_document_by_key(
    db: Session, *, project_id: uuid.UUID, key: str
) -> Document | None:
    return db.execute(
        select(Document).where(
            Document.project_id == project_id, Document.key == key
        )
    ).scalar_one_or_none()


def list_documents(db: Session, project_id: uuid.UUID) -> list[Document]:
    return list(
        db.execute(
            select(Document)
            .where(Document.project_id == project_id)
            .order_by(Document.key)
        ).scalars()
    )


def latest_revision(
    db: Session, document_id: uuid.UUID
) -> DocumentRevision | None:
    return db.execute(
        select(DocumentRevision)
        .where(DocumentRevision.document_id == document_id)
        .order_by(DocumentRevision.revision_number.desc())
        .limit(1)
    ).scalar_one_or_none()


def list_revisions(
    db: Session, document_id: uuid.UUID
) -> list[DocumentRevision]:
    return list(
        db.execute(
            select(DocumentRevision)
            .where(DocumentRevision.document_id == document_id)
            .order_by(DocumentRevision.revision_number.desc())
        ).scalars()
    )


def _title_from(content: str, fallback: str) -> str:
    match = _HEADING.search(content)
    if match:
        return match.group(1).strip()[:500]
    return fallback[:500]


def upsert_document(
    db: Session,
    *,
    project_id: uuid.UUID,
    key: str,
    title: str | None,
    content: str,
    source: str,
    path: str | None,
    actor_id: uuid.UUID,
    now: datetime,
    kind: str | None = None,
    dependency_keys: list[str] | None = None,
    import_batch: str | None = None,
) -> tuple[Document, DocumentRevision | None, bool, bool]:
    """Create or revise a document.

    Returns ``(document, revision_or_none, created_document, changed)``. When the
    bytes are identical to the latest revision no revision is written; supplied
    metadata (kind, dependencies, batch) is still refreshed.
    """

    normalized = _normalize_key(key)
    _lock_key(db, project_id, normalized)
    digest = sha256_of(content)

    document = get_document_by_key(db, project_id=project_id, key=normalized)
    created_document = document is None
    if document is None:
        document = Document(
            id=uuid.uuid4(),
            project_id=project_id,
            key=normalized,
            title=(title or normalized)[:500],
            source_kind="upload" if source == "upload" else "git_import",
            kind=kind or "document",
            dependency_keys=list(dependency_keys or []),
            import_batch=import_batch,
            path=path,
            created_by=actor_id,
            created_at=now,
        )
        db.add(document)
        db.flush()
        latest = None
    else:
        latest = latest_revision(db, document.id)
        if kind is not None:
            document.kind = kind
        if dependency_keys is not None:
            document.dependency_keys = list(dependency_keys)
        if import_batch is not None:
            document.import_batch = import_batch

    if latest is not None and latest.sha256 == digest:
        return document, latest, created_document, False

    number = 1 if latest is None else latest.revision_number + 1
    revision = DocumentRevision(
        id=uuid.uuid4(),
        document_id=document.id,
        revision_number=number,
        content=content,
        sha256=digest,
        source=source,
        created_by=actor_id,
        created_at=now,
    )
    db.add(revision)
    if title:
        document.title = title[:500]
    db.flush()
    return document, revision, created_document, True


def upload(
    db: Session,
    *,
    project_id: uuid.UUID,
    key: str,
    title: str,
    content: str,
    actor_id: uuid.UUID,
    now: datetime,
    max_bytes: int,
) -> tuple[Document, DocumentRevision | None, bool]:
    if len(content.encode("utf-8")) > max_bytes:
        raise _too_large(max_bytes)
    document, revision, _, changed = upsert_document(
        db,
        project_id=project_id,
        key=key,
        title=title,
        content=content,
        source="upload",
        path=None,
        actor_id=actor_id,
        now=now,
    )
    return document, (revision if changed else None), changed


def _resolve_import_path(source_path: str, roots: list[Path]) -> Path:
    """Resolve ``source_path`` and require it to live under an import root."""

    if not source_path:
        raise _invalid_source_path(source_path)
    try:
        candidate = Path(source_path).expanduser()
        if not candidate.is_absolute():
            candidate = Path.cwd() / candidate
        resolved = candidate.resolve(strict=True)
    except (OSError, RuntimeError):
        raise _invalid_source_path(source_path) from None
    if not resolved.is_file():
        raise _invalid_source_path(source_path)
    for root in roots:
        try:
            resolved.relative_to(root)
        except ValueError:
            continue
        return resolved
    raise _invalid_source_path(source_path)


def _append_import(
    imported: list[dict],
    document: Document,
    revision: DocumentRevision | None,
    created_doc: bool,
    changed: bool,
    *,
    sha256: str,
    title: str,
    dependency_keys: list[str],
    import_batch: str | None,
    kind: str,
) -> tuple[int, int, int]:
    """Record one imported document and return ``(created, updated, unchanged)``."""

    imported.append(
        {
            "document_id": str(document.id),
            "key": document.key,
            "title": title,
            "revision_number": (
                revision.revision_number if revision is not None else None
            ),
            "sha256": sha256,
            "dependency_keys": dependency_keys,
            "import_batch": import_batch,
            "kind": kind,
            "changed": changed,
        }
    )
    return (
        int(created_doc),
        int(changed and not created_doc),
        int(not changed),
    )


def _import_repository(
    db: Session,
    *,
    project_id: uuid.UUID,
    actor_id: uuid.UUID,
    now: datetime,
    roots: list[Path],
) -> dict:
    created = 0
    updated = 0
    unchanged = 0
    imported: list[dict] = []
    for root in roots:
        for file_path in sorted(root.rglob("*.md")):
            if not file_path.is_file():
                continue
            try:
                content = file_path.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError):
                continue
            relative = file_path.relative_to(root).as_posix()
            key = f"{root.name}/{relative}"[:255]
            title = _title_from(content, file_path.stem)
            digest = sha256_of(content)
            document, revision, created_doc, changed = upsert_document(
                db,
                project_id=project_id,
                key=key,
                title=title,
                content=content,
                source="git_import",
                path=str(file_path),
                actor_id=actor_id,
                now=now,
            )
            c, u, n = _append_import(
                imported,
                document,
                revision,
                created_doc,
                changed,
                sha256=digest,
                title=title,
                dependency_keys=[],
                import_batch=None,
                kind="document",
            )
            created += c
            updated += u
            unchanged += n
    return {
        "kind": "repository",
        "import_batch": None,
        "created": created,
        "updated": updated,
        "unchanged": unchanged,
        "documents": imported,
    }


def _import_explicit_batch(
    db: Session,
    *,
    project_id: uuid.UUID,
    actor_id: uuid.UUID,
    now: datetime,
    roots: list[Path],
    import_batch: str | None,
    documents: list[dict],
    kind: str,
) -> dict:
    """Import an explicit batch, validating every item before any write.

    Keys are stable document keys (for example ``TZ-04``). Dependencies must
    already exist in the project or be part of the same batch; nothing is
    auto-created for an unknown dependency. The whole batch is atomic: a single
    invalid item writes nothing and creates no assignments, tasks or approvals.
    """

    if not documents:
        raise _draft_batch_required()

    existing = set(
        db.execute(
            select(Document.key).where(Document.project_id == project_id)
        ).scalars()
    )

    seen: set[str] = set()
    for raw in documents:
        key = _normalize_key(str(raw.get("key") or ""))
        if key in seen:
            raise _duplicate_key(key)
        seen.add(key)

    valid_keys = existing | seen
    prepared: list[dict] = []
    for raw in documents:
        key = _normalize_key(str(raw.get("key") or ""))
        source_path = str(raw.get("source_path") or "")
        resolved = _resolve_import_path(source_path, roots)
        try:
            content = resolved.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            raise _invalid_source_path(source_path) from None
        digest = sha256_of(content)
        supplied = (raw.get("sha256") or "").strip().lower()
        if supplied and supplied != digest:
            raise _sha256_mismatch(key)
        dependencies: list[str] = []
        for dependency in raw.get("dependency_keys") or []:
            normalized = _normalize_key(str(dependency))
            if normalized not in valid_keys:
                raise _unknown_dependency(normalized)
            if normalized not in dependencies:
                dependencies.append(normalized)
        prepared.append(
            {
                "key": key,
                "title": raw.get("title") or _title_from(content, key),
                "content": content,
                "path": resolved,
                "sha256": digest,
                "dependency_keys": dependencies,
            }
        )

    created = 0
    updated = 0
    unchanged = 0
    imported: list[dict] = []
    for item in prepared:
        document, revision, created_doc, changed = upsert_document(
            db,
            project_id=project_id,
            key=item["key"],
            title=item["title"],
            content=item["content"],
            source="git_import",
            path=str(item["path"]),
            actor_id=actor_id,
            now=now,
            kind=kind,
            dependency_keys=item["dependency_keys"],
            import_batch=import_batch,
        )
        c, u, n = _append_import(
            imported,
            document,
            revision,
            created_doc,
            changed,
            sha256=item["sha256"],
            title=item["title"],
            dependency_keys=item["dependency_keys"],
            import_batch=import_batch,
            kind=kind,
        )
        created += c
        updated += u
        unchanged += n

    return {
        "kind": kind,
        "import_batch": import_batch,
        "created": created,
        "updated": updated,
        "unchanged": unchanged,
        "documents": imported,
    }


def import_documents(
    db: Session,
    *,
    project_id: uuid.UUID,
    actor_id: uuid.UUID,
    settings: Settings,
    now: datetime,
    source_filter: str | None = None,
    kind: str = "repository",
    import_batch: str | None = None,
    documents: list[dict] | None = None,
) -> dict:
    """Import documents either by scanning roots or from an explicit batch.

    ``source_filter`` restricts a scan to a single root by name. When
    ``documents`` is provided the scan is skipped and each item names its own
    ``key`` and ``source_path``; in that mode ``kind`` is stored on the document
    (``draft_tz`` for imported draft ТЗ, otherwise ``document``).
    """

    roots = default_import_roots(settings)
    if source_filter:
        roots = [root for root in roots if root.name == source_filter]
        if not roots:
            raise DomainError(
                status_code=404,
                reason_code="import_root_not_found",
                message="the requested import root is not configured",
            )

    if kind == "draft_tz" or documents is not None:
        return _import_explicit_batch(
            db,
            project_id=project_id,
            actor_id=actor_id,
            now=now,
            roots=roots,
            import_batch=import_batch,
            documents=documents or [],
            kind="draft_tz" if kind == "draft_tz" else "document",
        )

    return _import_repository(
        db,
        project_id=project_id,
        actor_id=actor_id,
        now=now,
        roots=roots,
    )
