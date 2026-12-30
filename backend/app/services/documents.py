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

from sqlalchemy import and_, delete, func, or_, select, text
from sqlalchemy.orm import Session

from app.config import Settings
from app.core.errors import DomainError
from app.models.document import (
    DOCUMENT_CATEGORIES,
    DOCUMENT_STATUSES,
    Document,
    DocumentLink,
    DocumentRevision,
)
from app.services.membership import PROJECT_ADMIN_ROLES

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


def _conflict() -> DomainError:
    return DomainError(
        status_code=409,
        reason_code="document_conflict",
        message=(
            "the document changed concurrently; reload it and retry with "
            "the current revision number"
        ),
    )


def _invalid_transition(status: str) -> DomainError:
    return DomainError(
        status_code=409,
        reason_code="invalid_document_transition",
        message=f"document in status '{status}' does not allow this transition",
    )


def _git_import_read_only() -> DomainError:
    return DomainError(
        status_code=422,
        reason_code="git_import_content_read_only",
        message=(
            "the content of a git_import document is owned by its repository "
            "source; edit the source and re-import instead"
        ),
    )


def _invalid_update() -> DomainError:
    return DomainError(
        status_code=422,
        reason_code="invalid_document_update",
        message=(
            "a null value is only allowed for 'summary'; omitted fields are "
            "left unchanged"
        ),
    )


def _unknown_category() -> DomainError:
    return DomainError(
        status_code=422,
        reason_code="unknown_document_category",
        message="category must be one of: " + ", ".join(DOCUMENT_CATEGORIES),
    )


def _unknown_revision() -> DomainError:
    return DomainError(
        status_code=404,
        reason_code="revision_not_found",
        message="the requested document revision does not exist",
    )


def _bad_link_target(target: str) -> DomainError:
    return DomainError(
        status_code=422,
        reason_code="unknown_link_target",
        message=(
            f"link target '{target}' does not reference a document of the "
            "same project"
        ),
    )


def _self_link() -> DomainError:
    return DomainError(
        status_code=422,
        reason_code="document_self_link",
        message="a document cannot link to itself",
    )


def _revision_required() -> DomainError:
    return DomainError(
        status_code=422,
        reason_code="expected_row_version_required",
        message=(
            "this document exists already; send the current row_version "
            "as expected_row_version to prove you saw its latest state"
        ),
    )


def _source_mismatch() -> DomainError:
    return DomainError(
        status_code=422,
        reason_code="document_source_mismatch",
        message=(
            "the document was created by a different storage mode; repository "
            "content changes through import, uploaded content through the API"
        ),
    )


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _normalize_tags(raw: list[str]) -> list[str]:
    normalized: list[str] = []
    for tag in raw:
        value = (tag or "").strip()
        if value and value not in normalized:
            normalized.append(value)
    return normalized


def _check_conflict(document: Document, expected: int) -> None:
    """Reject a write based on a stale state version (KNOW-01.2).

    Callers must have re-read the document after acquiring the advisory
    lock, so ``document.row_version`` is the committed state.
    """

    if document.row_version != expected:
        raise _conflict()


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
    expected_row_version: int | None = None,
) -> tuple[Document, DocumentRevision | None, bool, bool]:
    """Create or revise a document.

    Returns ``(document, revision_or_none, created_document, changed)``. When the
    bytes are identical to the latest revision no revision is written; supplied
    metadata (kind, dependencies, batch) is still refreshed. The storage mode is
    immutable per key: an upload never rewrites a ``git_import`` document and an
    import never rewrites an uploaded one (KNOW-01.1). A content change on an
    approved document reverts its status to ``draft`` for re-approval. The
    document row is read after the advisory lock, so the state version check
    always sees the committed value (KNOW-01.2).
    """

    normalized = _normalize_key(key)
    _lock_key(db, project_id, normalized)
    digest = sha256_of(content)

    document = get_document_by_key(db, project_id=project_id, key=normalized)
    created_document = document is None
    if document is None:
        if expected_row_version is not None:
            # The caller operated on a version of a document that does not
            # exist (yet); refuse instead of silently creating it.
            raise _conflict()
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
        incoming_source = "upload" if source == "upload" else "git_import"
        if document.source_kind != incoming_source:
            if document.source_kind == "git_import":
                raise _git_import_read_only()
            raise _source_mismatch()
        if expected_row_version is not None:
            _check_conflict(document, expected_row_version)
        latest = latest_revision(db, document.id)
        import_metadata_changed = False
        if kind is not None and kind != document.kind:
            document.kind = kind
            import_metadata_changed = True
        if dependency_keys is not None and list(dependency_keys) != list(
            document.dependency_keys or []
        ):
            document.dependency_keys = list(dependency_keys)
            import_metadata_changed = True
        if import_batch is not None and import_batch != document.import_batch:
            document.import_batch = import_batch
            import_metadata_changed = True

    if latest is not None and latest.sha256 == digest:
        if not created_document and import_metadata_changed:
            # Service metadata of an import changed even though the bytes
            # did not: the document state still moves (KNOW-01.2).
            document.row_version += 1
            db.flush()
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
    if document.status == "approved":
        # A new revision invalidates the previous approval (KNOW-01.1 §1).
        document.status = "draft"
    if not created_document:
        # A new document starts at the server default 1; only an existing
        # document changes state here (KNOW-01.2 §1).
        document.row_version += 1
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
    category: str | None = None,
    summary: str | None = None,
    tags: list[str] | None = None,
    expected_row_version: int | None = None,
) -> tuple[Document, DocumentRevision | None, bool]:
    if len(content.encode("utf-8")) > max_bytes:
        raise _too_large(max_bytes)
    if category is not None and category not in DOCUMENT_CATEGORIES:
        raise _unknown_category()
    normalized = _normalize_key(key)
    # Existence is decided inside the locked section (KNOW-01.2 §3): two
    # concurrent creations with the same key are serialized by the advisory
    # lock and the loser is told to reload instead of bypassing version
    # control or tripping the unique constraint.
    _lock_key(db, project_id, normalized)
    if (
        expected_row_version is None
        and get_document_by_key(
            db, project_id=project_id, key=normalized
        ) is not None
    ):
        # Re-uploading an existing document must prove it saw the current
        # state; otherwise a concurrent editor could be overwritten
        # (KNOW-01.1 §2).
        raise _revision_required()
    document, revision, created, changed = upsert_document(
        db,
        project_id=project_id,
        key=key,
        title=title,
        content=content,
        source="upload",
        path=None,
        actor_id=actor_id,
        now=now,
        expected_row_version=expected_row_version,
    )
    if created:
        # Catalog fields seed a new document; existing documents are edited
        # through ``update_document`` so re-uploads never clobber metadata.
        if category is not None:
            document.category = category
        if summary is not None:
            document.summary = summary
        if tags:
            document.tags = _normalize_tags(tags)
        db.flush()
    return document, (revision if changed else None), changed


def get_revision(
    db: Session, document_id: uuid.UUID, revision_number: int
) -> DocumentRevision | None:
    return db.execute(
        select(DocumentRevision).where(
            DocumentRevision.document_id == document_id,
            DocumentRevision.revision_number == revision_number,
        )
    ).scalar_one_or_none()


def list_links(db: Session, document_id: uuid.UUID) -> list[DocumentLink]:
    return list(
        db.execute(
            select(DocumentLink)
            .where(DocumentLink.from_document_id == document_id)
            .order_by(DocumentLink.created_at, DocumentLink.to_document_id)
        ).scalars()
    )


def _replace_links(
    db: Session,
    *,
    document: Document,
    targets: list[uuid.UUID],
    actor_id: uuid.UUID,
    now: datetime,
) -> None:
    """Replace the outgoing link set of a document atomically.

    Targets must be existing documents of the same project; a document never
    links to itself. Duplicates in the payload collapse to a single link.
    """

    unique: list[uuid.UUID] = []
    for target in targets:
        if target == document.id:
            raise _self_link()
        if target not in unique:
            unique.append(target)
    if unique:
        rows = db.execute(
            select(Document.id, Document.project_id).where(
                Document.id.in_(unique)
            )
        ).all()
        found = {
            row_id: row_project for row_id, row_project in rows
        }
        for target in unique:
            if found.get(target) != document.project_id:
                raise _bad_link_target(str(target))
    db.execute(
        delete(DocumentLink).where(
            DocumentLink.from_document_id == document.id
        )
    )
    for target in unique:
        db.add(
            DocumentLink(
                from_document_id=document.id,
                to_document_id=target,
                created_by=actor_id,
                created_at=now,
            )
        )


def update_document(
    db: Session,
    *,
    document: Document,
    changes: dict,
    actor_id: uuid.UUID,
    now: datetime,
    max_bytes: int,
) -> DocumentRevision | None:
    """Apply a KNOW-01 catalog edit and return the new revision, if any.

    ``changes`` carries only the provided fields (the API layer strips unset
    ones). Content changes append an immutable revision; metadata changes
    update the current row. The mandatory ``expected_row_version`` guard
    rejects writes based on a stale state version; the document is re-read
    after the advisory lock so the check sees the committed state
    (KNOW-01.2). Every actual change increments ``row_version``.
    """

    _lock_key(db, document.project_id, document.key)
    # Re-read after the lock: another transaction may have committed between
    # our first read and the lock acquisition (KNOW-01.2 §2).
    db.refresh(document)
    for field in ("title", "category", "tags", "links"):
        if field in changes and changes[field] is None:
            raise _invalid_update()

    expected = changes.get("expected_row_version")
    if expected is None:
        # Version control is mandatory for every edit, metadata and content
        # alike (KNOW-01.1 §2).
        raise _revision_required()
    _check_conflict(document, expected)

    touched = False
    if "category" in changes:
        if changes["category"] not in DOCUMENT_CATEGORIES:
            raise _unknown_category()
        document.category = changes["category"]
        touched = True
    if "title" in changes:
        document.title = str(changes["title"])[:500]
        touched = True
    if "summary" in changes:
        document.summary = changes["summary"]
        touched = True
    if "tags" in changes:
        document.tags = _normalize_tags(changes["tags"])
        touched = True
    if "links" in changes:
        _replace_links(
            db,
            document=document,
            targets=changes["links"],
            actor_id=actor_id,
            now=now,
        )
        touched = True

    content = changes.get("content")
    if content is None:
        if touched:
            document.row_version += 1
            db.flush()
        return None
    if document.source_kind == "git_import":
        raise _git_import_read_only()
    if len(content.encode("utf-8")) > max_bytes:
        raise _too_large(max_bytes)
    latest = latest_revision(db, document.id)
    if latest is not None and latest.sha256 == sha256_of(content):
        if touched:
            document.row_version += 1
            db.flush()
        return None
    number = 1 if latest is None else latest.revision_number + 1
    revision = DocumentRevision(
        id=uuid.uuid4(),
        document_id=document.id,
        revision_number=number,
        content=content,
        sha256=sha256_of(content),
        source="edit",
        created_by=actor_id,
        created_at=now,
    )
    db.add(revision)
    if document.status == "approved":
        # A new revision invalidates the previous approval (KNOW-01.1 §1).
        document.status = "draft"
    document.row_version += 1
    db.flush()
    return revision


def approve_document(
    db: Session,
    *,
    document: Document,
    actor_id: uuid.UUID,
    now: datetime,
    expected_row_version: int,
) -> Document:
    _lock_key(db, document.project_id, document.key)
    db.refresh(document)
    _check_conflict(document, expected_row_version)
    if document.status != "draft":
        raise _invalid_transition(document.status)
    document.status = "approved"
    document.row_version += 1
    document.updated_at = now
    return document


def archive_document(
    db: Session,
    *,
    document: Document,
    actor_id: uuid.UUID,
    now: datetime,
    expected_row_version: int,
) -> Document:
    _lock_key(db, document.project_id, document.key)
    db.refresh(document)
    _check_conflict(document, expected_row_version)
    if document.status == "archived":
        raise _invalid_transition(document.status)
    document.status = "archived"
    document.row_version += 1
    document.updated_at = now
    return document


def restore_revision(
    db: Session,
    *,
    document: Document,
    revision_number: int,
    actor_id: uuid.UUID,
    now: datetime,
    expected_row_version: int,
) -> DocumentRevision:
    """Restore an older version as a new latest revision (KNOW-01 §5).

    Restoring never rewrites history: the previous revisions stay untouched
    and a fresh revision carrying the restored content is appended. The
    ``expected_row_version`` guard is mandatory: restoring is a content change
    like any other (KNOW-01.1 §2) and it reverts an approved document to
    ``draft`` (KNOW-01.1 §1).
    """

    if document.source_kind == "git_import":
        raise _git_import_read_only()
    _lock_key(db, document.project_id, document.key)
    db.refresh(document)
    _check_conflict(document, expected_row_version)
    source = get_revision(db, document.id, revision_number)
    if source is None:
        raise _unknown_revision()
    latest = latest_revision(db, document.id)
    number = 1 if latest is None else latest.revision_number + 1
    revision = DocumentRevision(
        id=uuid.uuid4(),
        document_id=document.id,
        revision_number=number,
        content=source.content,
        sha256=source.sha256,
        source="restore",
        created_by=actor_id,
        created_at=now,
    )
    db.add(revision)
    if document.status == "approved":
        document.status = "draft"
    document.row_version += 1
    db.flush()
    return revision


def search_documents(
    db: Session,
    project_id: uuid.UUID,
    *,
    query: str | None = None,
    category: str | None = None,
    status: str | None = None,
    tags: list[str] | None = None,
) -> list[Document]:
    """List project documents with KNOW-01 search and catalog filters."""

    stmt = select(Document).where(Document.project_id == project_id)
    if category:
        if category not in DOCUMENT_CATEGORIES:
            raise _unknown_category()
        stmt = stmt.where(Document.category == category)
    if status:
        if status not in DOCUMENT_STATUSES:
            raise DomainError(
                status_code=422,
                reason_code="unknown_document_status",
                message="status must be one of: " + ", ".join(DOCUMENT_STATUSES),
            )
        stmt = stmt.where(Document.status == status)
    for tag in tags or []:
        stmt = stmt.where(Document.tags.contains([tag]))
    if query:
        pattern = f"%{_escape_like(query)}%"
        latest_numbers = (
            select(
                DocumentRevision.document_id.label("document_id"),
                func.max(DocumentRevision.revision_number).label("revision_number"),
            )
            .group_by(DocumentRevision.document_id)
            .subquery()
        )
        content_match = Document.id.in_(
            select(DocumentRevision.document_id)
            .join(
                latest_numbers,
                (DocumentRevision.document_id == latest_numbers.c.document_id)
                & (
                    DocumentRevision.revision_number
                    == latest_numbers.c.revision_number
                ),
            )
            .where(DocumentRevision.content.ilike(pattern, escape="\\"))
        )
        stmt = stmt.where(
            or_(
                Document.title.ilike(pattern, escape="\\"),
                Document.summary.ilike(pattern, escape="\\"),
                content_match,
            )
        )
    stmt = stmt.order_by(Document.key)
    return list(db.execute(stmt).scalars())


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
