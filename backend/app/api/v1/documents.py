"""Project documents API (ТЗ-03 stage 2): repository import and uploads."""

import uuid

from fastapi import APIRouter, Depends, Request
from sqlalchemy.orm import Session

from app.api.deps import (
    Principal,
    client_ip,
    enforce_scope,
    get_db,
    get_principal,
    get_settings,
    require_csrf,
)
from app.api.v1.schemas import DocumentImportRequest, DocumentUploadRequest
from app.api.v1.serializers import document_dict, document_revision_dict
from app.config import Settings
from app.core.errors import DomainError
from app.core.logging import request_id_var
from app.models.document import Document
from app.services import documents as service
from app.services.audit import record_audit
from app.services.auth import utcnow
from app.services.collab import READ_ROLES, WRITE_ROLES
from app.services.membership import active_membership

router = APIRouter()


def _require_project_access(
    db: Session,
    principal: Principal,
    project_id: uuid.UUID,
    *,
    write: bool,
) -> None:
    membership = active_membership(
        db,
        participant_id=principal.participant_id,
        scope_kind="project",
        scope_id=project_id,
    )
    roles = WRITE_ROLES if write else READ_ROLES
    if membership is None or membership.role not in roles:
        raise DomainError(
            status_code=404,
            reason_code="not_found",
            message="project not found",
        )


def _document_or_404(
    db: Session, principal: Principal, document_id: uuid.UUID, *, write: bool
) -> Document:
    document = service.get_document(db, document_id)
    if document is None:
        raise DomainError(
            status_code=404, reason_code="not_found", message="document not found"
        )
    _require_project_access(db, principal, document.project_id, write=write)
    return document


@router.get("/projects/{project_id}/documents")
def list_documents(
    project_id: uuid.UUID,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "documents:read")
    _require_project_access(db, principal, project_id, write=False)
    documents = service.list_documents(db, project_id)
    return {
        "documents": [
            document_dict(document, service.latest_revision(db, document.id))
            for document in documents
        ]
    }


@router.post("/projects/{project_id}/documents", status_code=201)
def upload_document(
    project_id: uuid.UUID,
    body: DocumentUploadRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict:
    enforce_scope(principal, "documents:write")
    _require_project_access(db, principal, project_id, write=True)
    document, revision, _ = service.upload(
        db,
        project_id=project_id,
        key=body.key,
        title=body.title,
        content=body.content,
        actor_id=principal.participant_id,
        now=utcnow(),
        max_bytes=settings.colleague_document_max_bytes,
    )
    record_audit(
        db,
        action="document.upload",
        result="allow",
        actor_participant_id=principal.participant_id,
        target_type="document",
        target_id=str(document.id),
        project_id=project_id,
        request_id=request_id_var.get(),
        ip=client_ip(request),
        details={"key": document.key, "changed": revision is not None},
    )
    db.commit()
    return {
        "document": document_dict(document, service.latest_revision(db, document.id)),
        "changed": revision is not None,
    }


@router.post("/projects/{project_id}/documents/import")
def import_documents(
    project_id: uuid.UUID,
    body: DocumentImportRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict:
    enforce_scope(principal, "documents:write")
    _require_project_access(db, principal, project_id, write=True)
    result = service.import_documents(
        db,
        project_id=project_id,
        actor_id=principal.participant_id,
        settings=settings,
        now=utcnow(),
        source_filter=body.source,
        kind=body.kind,
        import_batch=body.import_batch,
        documents=[item.model_dump() for item in body.documents]
        if body.documents
        else None,
    )
    record_audit(
        db,
        action="document.import",
        result="allow",
        actor_participant_id=principal.participant_id,
        target_type="project",
        target_id=str(project_id),
        project_id=project_id,
        request_id=request_id_var.get(),
        ip=client_ip(request),
        details={
            "kind": result.get("kind", body.kind),
            "import_batch": result.get("import_batch", body.import_batch),
            "created": result["created"],
            "updated": result["updated"],
            "unchanged": result["unchanged"],
        },
    )
    db.commit()
    return result


@router.get("/documents/{document_id}")
def get_document(
    document_id: uuid.UUID,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "documents:read")
    document = _document_or_404(db, principal, document_id, write=False)
    return {
        "document": document_dict(document, service.latest_revision(db, document.id))
    }


@router.get("/documents/{document_id}/revisions")
def list_document_revisions(
    document_id: uuid.UUID,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "documents:read")
    document = _document_or_404(db, principal, document_id, write=False)
    revisions = service.list_revisions(db, document.id)
    return {"revisions": [document_revision_dict(r) for r in revisions]}
