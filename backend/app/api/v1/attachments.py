"""Chat attachment upload and download endpoints (UX-CHAT-02 C1).

Uploads are multipart/form-data with a hard byte ceiling for the raw body.
The stored kind is decided server-side by magic-byte sniffing; the declared
Content-Type is ignored. Downloads serve the stored bytes with restrictive
headers; the CSP default-src 'none' and nosniff keep the payload inert. No
new policy actions are introduced here.
"""
import uuid
from urllib.parse import quote

from fastapi import APIRouter, Depends, File, Response, UploadFile
from sqlalchemy.orm import Session

from app.api.deps import Principal, get_db, get_principal, get_settings, require_csrf
from app.api.v1.management_chat import session_actor
from app.api.v1.strategy_chat import access as strategy_access
from app.config import Settings
from app.models.attachment import Attachment
from app.services import attachments, management_chat as chat

router = APIRouter()


@router.post("/projects/{project_id}/attachments", status_code=201)
def upload(project_id: uuid.UUID, file: UploadFile = File(...),
           principal: Principal = Depends(require_csrf), db: Session = Depends(get_db),
           settings: Settings = Depends(get_settings)):
    actor = session_actor(principal)
    project, _ = chat.access(db, project_id, actor)
    data = file.file.read(attachments.MAX_IMAGE_BYTES + 1)
    if file.file.read(1):
        attachments.deny("attachment_too_large", 413)
    attachment = attachments.create_upload(
        db, project_id=project.id, uploader_id=actor,
        filename=attachments.sanitize_filename(file.filename or ""), data=data,
        settings=settings,
    )
    result = attachments.public(attachment)
    db.commit()
    return result


@router.get("/attachments/{attachment_id}/content")
def download(attachment_id: uuid.UUID,
             principal: Principal = Depends(get_principal), db: Session = Depends(get_db),
             settings: Settings = Depends(get_settings)):
    actor = session_actor(principal)
    attachment = db.get(Attachment, attachment_id)
    if attachment is None:
        attachments.deny("attachment_not_found", 404)
    if actor != attachment.uploader_participant_id:
        # Bound attachments are readable by the project roles; staged ones
        # only by their uploader. Everything else is a plain 404.
        if attachment.message_id is None:
            attachments.deny("attachment_not_found", 404)
        strategy_access(db, attachment.project_id, actor)
    data = attachments.read_content(attachment, settings)
    disposition = "inline" if attachment.kind == "image" else "attachment"
    return Response(
        content=data,
        media_type=attachment.mime,
        headers={
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "private, max-age=300",
            "Content-Security-Policy": "default-src 'none'",
            "Content-Disposition": f"{disposition}; filename*=UTF-8''{quote(attachment.filename, safe='')}",
        },
    )
