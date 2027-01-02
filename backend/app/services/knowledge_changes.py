"""Trusted application of accepted KNOW-04 knowledge proposals (ADR-051).

``apply`` is the single point of document change for v2 proposals: the target
is locked and re-read, the pinned ``row_version`` and base revision are
verified, and only then the exact agreed action is executed through the
existing KNOW-01 document service. Git-import documents are proposals-only
(KNOW-04.1 п.6): their content is owned by the repository source.
"""

from __future__ import annotations

import hashlib
import json
import uuid

from sqlalchemy.orm import Session

from app.core.errors import DomainError
from app.models.collab import Discussion, Proposal
from app.models.document import Document
from app.services import documents as documents_service
from app.services.audit import record_audit


def canonical_digest(change: dict) -> str:
    """SHA-256 over the canonical JSON of every field except ``digest``."""

    payload = {key: value for key, value in change.items() if key != "digest"}
    canonical = json.dumps(
        payload, sort_keys=True, ensure_ascii=False, separators=(",", ":")
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _git_import_read_only() -> DomainError:
    return DomainError(
        status_code=422,
        reason_code="git_import_read_only",
        message=(
            "a git_import document is read-only: the proposal is kept as "
            "information and is never applied automatically"
        ),
    )


def _conflict() -> DomainError:
    return DomainError(
        status_code=409,
        reason_code="document_conflict",
        message="the document state does not match the version pinned by the proposal",
    )


def _changed() -> DomainError:
    return DomainError(
        status_code=409,
        reason_code="document_changed",
        message="the document moved past the base revision pinned by the proposal",
    )


def verify(db: Session, *, project_id: uuid.UUID, change: dict) -> Document | None:
    """Lock and re-check the target without mutating anything.

    Raises ``422 git_import_read_only`` for a non-appliable proposal,
    ``409 document_conflict`` when the pinned ``row_version`` moved and
    ``409 document_changed`` when the latest revision is past the base.
    """

    if change.get("appliable") is False:
        raise _git_import_read_only()
    target = change.get("target") or {}
    action = change.get("action")
    if action == "create_document":
        key = documents_service._normalize_key(target.get("key") or "")
        documents_service._lock_key(db, project_id, key)
        if (
            documents_service.get_document_by_key(db, project_id=project_id, key=key)
            is not None
        ):
            raise _conflict()
        return None
    document_id = target.get("document_id")
    document = db.get(Document, uuid.UUID(str(document_id))) if document_id else None
    if document is None or document.project_id != project_id:
        raise _changed()
    documents_service._lock_key(db, project_id, document.key)
    db.refresh(document)
    if document.row_version != target.get("expected_row_version"):
        raise _conflict()
    latest = documents_service.latest_revision(db, document.id)
    if (str(latest.id) if latest else None) != target.get("base_revision_id"):
        raise _changed()
    return document


def apply(
    db: Session,
    *,
    proposal: Proposal,
    change: dict,
    actor_id: uuid.UUID,
    now,
    max_bytes: int,
    closed_sources_confirmed: bool = False,
) -> tuple[Document, object | None]:
    """Apply an accepted v2 proposal; return ``(document, revision|None)``.

    The checks run again inside the caller's transaction immediately before
    the write, so the decision and the application are atomic (KNOW-04.1 п.2).
    ``closed_sources_confirmed`` records in the audit that the owner
    explicitly confirmed the publication of closed-channel materials
    (KNOW-04.2 §5.3).
    """

    project_id = uuid.UUID(str(change["project"]))
    action = change.get("action")
    target = change.get("target") or {}
    document = verify(db, project_id=project_id, change=change)
    revision = None

    if action == "create_document":
        metadata = change.get("metadata") or {}
        content = change.get("content") or ""
        if len(content.encode("utf-8")) > max_bytes:
            raise documents_service._too_large(max_bytes)
        document, revision, _changed = documents_service.upload(
            db,
            project_id=project_id,
            key=target["key"],
            title=change.get("title") or target["key"],
            content=content,
            actor_id=actor_id,
            now=now,
            max_bytes=max_bytes,
            category=metadata.get("category"),
            summary=metadata.get("summary"),
            tags=metadata.get("tags"),
        )
        links = change.get("links") or []
        if links:
            documents_service.update_document(
                db,
                document=document,
                changes={"links": [uuid.UUID(str(item)) for item in links],
                         "expected_row_version": document.row_version},
                actor_id=actor_id,
                now=now,
                max_bytes=max_bytes,
            )
    elif action == "update_content":
        content = change.get("content")
        if content is None:
            raise DomainError(
                status_code=422,
                reason_code="invalid_proposal_content",
                message="update_content requires stored content",
            )
        if len(content.encode("utf-8")) > max_bytes:
            raise documents_service._too_large(max_bytes)
        _document, revision, _created_document, _changed = documents_service.upsert_document(
            db,
            project_id=project_id,
            key=document.key,
            title=None,
            content=content,
            source="upload",
            path=None,
            actor_id=actor_id,
            now=now,
            expected_row_version=target.get("expected_row_version"),
        )
    elif action == "update_metadata":
        metadata = change.get("metadata") or {}
        changes: dict = {"expected_row_version": target.get("expected_row_version")}
        if change.get("title") is not None:
            changes["title"] = change["title"]
        if "category" in metadata and metadata["category"] is not None:
            changes["category"] = metadata["category"]
        if "summary" in metadata and metadata["summary"] is not None:
            changes["summary"] = metadata["summary"]
        if "tags" in metadata and metadata["tags"] is not None:
            changes["tags"] = metadata["tags"]
        documents_service.update_document(
            db,
            document=document,
            changes=changes,
            actor_id=actor_id,
            now=now,
            max_bytes=max_bytes,
        )
    elif action == "add_links":
        existing = [
            link.to_document_id
            for link in documents_service.list_links(db, document.id)
        ]
        union = list(existing)
        for item in change.get("links") or []:
            target_id = uuid.UUID(str(item))
            if target_id not in union:
                union.append(target_id)
        documents_service.update_document(
            db,
            document=document,
            changes={"links": union,
                     "expected_row_version": target.get("expected_row_version")},
            actor_id=actor_id,
            now=now,
            max_bytes=max_bytes,
        )
    else:
        raise DomainError(
            status_code=422,
            reason_code="invalid_proposal_action",
            message=f"unknown proposal action '{action}'",
        )

    record_audit(
        db,
        action="proposal.apply",
        result="allow",
        actor_participant_id=actor_id,
        project_id=project_id,
        target_type="document",
        target_id=str(document.id),
        details={
            "proposal_id": str(proposal.id),
            "action": action,
            "row_version": document.row_version,
            "closed_sources_confirmed": bool(closed_sources_confirmed),
        },
    )
    return document, revision


def proposal_detail(
    db: Session, *, proposal_id: uuid.UUID, viewer_id: uuid.UUID
) -> dict:
    """Serializer payload for ``GET /proposals/{id}`` (owner only).

    Adds the stored content (for the UI diff), the current state of the
    target document, the pinned base revision and the ``closed_sources``
    flag. Access mirrors the secretary channel: only the project owner,
    everybody else gets 404 (KNOW-04.2 §5.3).
    """

    from app.api.v1.serializers import proposal_dict
    from app.models.document import DocumentRevision
    from app.services import knowledge_sources, secretary_chat

    proposal = db.get(Proposal, proposal_id)
    if proposal is None:
        raise DomainError(status_code=404, reason_code="not_found", message="proposal not found")
    discussion = db.get(Discussion, proposal.discussion_id)
    if discussion is None:
        raise DomainError(status_code=404, reason_code="not_found", message="proposal not found")
    secretary_chat.access(db, discussion.project_id, viewer_id)

    change = proposal.document_change or {}
    data = proposal_dict(proposal, db=db, viewer_id=viewer_id)
    data["content"] = change.get("content") if change.get("v") == 2 else proposal.body
    if change.get("v") == 2:
        data["closed_sources"] = bool(
            knowledge_sources.closed_source_refs(db, change.get("sources"))
        )
        target = change.get("target") or {}
        state = None
        document_id = target.get("document_id")
        document = db.get(Document, uuid.UUID(str(document_id))) if document_id else None
        if document is not None:
            latest = documents_service.latest_revision(db, document.id)
            state = {
                "document_id": str(document.id),
                "key": document.key,
                "title": document.title,
                "row_version": document.row_version,
                "latest_revision_id": str(latest.id) if latest else None,
            }
        base = None
        base_revision_id = target.get("base_revision_id")
        if base_revision_id:
            revision = db.get(
                DocumentRevision, uuid.UUID(str(base_revision_id))
            )
            if revision is not None:
                base = {
                    "id": str(revision.id),
                    "number": revision.revision_number,
                    "content": revision.content,
                }
        data["target_document"] = state
        data["base_revision"] = base
    return data
