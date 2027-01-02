"""Chat attachments: sniffing, staged storage on disk and message binding.

Attachments are uploaded before they are referenced from a message. A staged
attachment carries a time-limited ``expires_at`` (``STAGED_TTL_HOURS``) and is
bound to exactly one message by the send endpoints, which clears the deadline.
Binary payloads live under ``Settings.attachments_dir`` as
``<attachments_dir>/<project_id>/<attachment_id>.bin``; the database keeps
metadata only. This service never publishes attachments to documents or
knowledge and never executes their content.

Image kinds are decided by magic-byte sniffing (the client-declared
Content-Type is ignored); text kinds by a strict UTF-8 decode of a known
extension. Anything else is rejected.
"""

import hashlib
import os
import uuid
from datetime import timedelta

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import Settings
from app.core.errors import DomainError
from app.models.attachment import Attachment
from app.models.collab import Discussion, Message
from app.models.gateway import Colleague, ModelConfig
from app.services import gateway as gateway_service
from app.services.auth import utcnow

MAX_IMAGE_BYTES = 5 * 1024 * 1024
MAX_TEXT_BYTES = 1024 * 1024
# Total image payload bound to one message (UX-CHAT-02 C2).
MAX_IMAGE_TOTAL_BYTES = 10 * 1024 * 1024
MAX_PER_MESSAGE = 10
STAGED_TTL_HOURS = 24
IMAGE_MIMES = frozenset({"image/png", "image/jpeg", "image/webp"})
TEXT_EXTENSIONS = {
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".csv": "text/csv",
    ".json": "application/json",
}

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
JPEG_SIGNATURE = b"\xff\xd8\xff"


def deny(code, status=409):
    raise DomainError(status_code=status, reason_code=code, message=code)


def can_read(db: Session, attachment: Attachment, actor_id: uuid.UUID) -> tuple[bool, ...]:
    """Whether ``actor_id`` may download ``attachment`` (UX-CHAT-02 E1, CR-01).

    Only the existing chat access helpers decide; no role matrix is invented
    here and the uploader never gets a bypass of their own. The helpers
    resolve the active membership on every call, so a revoked or archived
    membership, a dropped lead/advisor role or a moderation hide takes
    effect on the next request; nothing is cached on the row. Denials come
    back as ``(False,)`` so the route can answer with the same 404 as a
    missing row and never disclose that an attachment exists.
    """
    # Deferred imports: the strategy chat helpers live in the API layer and
    # import this service at module load.
    from app.api.v1.strategy_chat import access as strategy_access, scope as strategy_scope
    from app.services import management_chat as chat

    project_id = attachment.project_id
    if attachment.message_id is None:
        # Staged: only the uploader, and only while they still hold an
        # owner/lead seat (active membership, not a viewer).
        if attachment.uploader_participant_id != actor_id:
            return (False,)
        try:
            chat.access(db, project_id, actor_id)
        except DomainError:
            return (False,)
        return (True, attachment)
    message = db.get(Message, attachment.message_id)
    if message is None or attachment.discussion_id is None:
        return (False,)
    discussion = db.get(Discussion, attachment.discussion_id)
    if discussion is None:
        return (False,)
    try:
        if discussion.kind == "strategy":
            _, is_owner = strategy_access(db, project_id, actor_id)
        elif discussion.kind == "task_management":
            if discussion.task_id is None:
                return (False,)
            _, is_owner, _, _ = strategy_scope(db, project_id, actor_id, discussion.task_id)
        elif discussion.kind == "management":
            _, is_owner = chat.access(db, project_id, actor_id)
        else:
            return (False,)
    except DomainError:
        return (False,)
    if message.hidden_at is not None and not is_owner:
        return (False,)
    return (True, attachment)


def sniff_image(data: bytes) -> str | None:
    """Return the real image MIME by magic bytes, or ``None``."""
    if data.startswith(PNG_SIGNATURE):
        return "image/png"
    if data.startswith(JPEG_SIGNATURE):
        return "image/jpeg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None


def classify(filename: str, data: bytes) -> tuple[str, str, str | None]:
    """Decide ``(kind, mime, text_content)`` for a candidate upload."""
    if not data:
        deny("attachment_invalid", 400)
    mime = sniff_image(data)
    if mime is not None:
        if len(data) > MAX_IMAGE_BYTES:
            deny("attachment_too_large", 413)
        return "image", mime, None
    extension = os.path.splitext(filename)[1].lower()
    mime = TEXT_EXTENSIONS.get(extension)
    if mime is None:
        deny("attachment_unsupported_type", 415)
    if len(data) > MAX_TEXT_BYTES:
        deny("attachment_too_large", 413)
    if b"\x00" in data:
        deny("attachment_unsupported_type", 415)
    try:
        text_content = data.decode("utf-8")
    except UnicodeDecodeError:
        deny("attachment_unsupported_type", 415)
    return "text", mime, text_content


def sanitize_filename(name: str) -> str:
    """Strip any path and control characters; cap the length at 255 chars."""
    cleaned = name.replace("\\", "/").rsplit("/", 1)[-1]
    cleaned = "".join(
        char for char in cleaned if ord(char) >= 32 and ord(char) != 127
    ).strip()
    return cleaned[:255] or "file"


def _remove_content(attachment: Attachment, settings: Settings) -> None:
    try:
        os.remove(
            os.path.join(
                settings.attachments_dir, str(attachment.project_id),
                f"{attachment.id}.bin",
            )
        )
    except OSError:
        pass


def purge_expired(db: Session, project_id: uuid.UUID, settings: Settings) -> None:
    """Delete staged attachments of the project whose deadline has passed."""
    expired = list(db.scalars(select(Attachment).where(
        Attachment.project_id == project_id,
        Attachment.message_id.is_(None),
        Attachment.expires_at <= utcnow(),
    )))
    for attachment in expired:
        _remove_content(attachment, settings)
        db.delete(attachment)
    if expired:
        db.flush()


def create_upload(
    db: Session,
    *,
    project_id: uuid.UUID,
    uploader_id: uuid.UUID,
    filename: str,
    data: bytes,
    settings: Settings,
) -> Attachment:
    """Classify, write to disk atomically and stage a new attachment row."""
    purge_expired(db, project_id, settings)
    kind, mime, text_content = classify(sanitize_filename(filename), data)
    attachment = Attachment(
        id=uuid.uuid4(),
        project_id=project_id,
        uploader_participant_id=uploader_id,
        filename=sanitize_filename(filename),
        mime=mime,
        kind=kind,
        size_bytes=len(data),
        sha256=hashlib.sha256(data).hexdigest(),
        text_content=text_content,
        created_at=utcnow(),
        expires_at=utcnow() + timedelta(hours=STAGED_TTL_HOURS),
    )
    directory = os.path.join(settings.attachments_dir, str(project_id))
    os.makedirs(directory, exist_ok=True)
    target = os.path.join(directory, f"{attachment.id}.bin")
    temporary = os.path.join(directory, f".{attachment.id}.tmp")
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(data)
        os.replace(temporary, target)
    except BaseException:
        try:
            os.remove(temporary)
        except OSError:
            pass
        raise
    db.add(attachment)
    db.flush()
    return attachment


def bind(
    db: Session,
    *,
    project_id: uuid.UUID,
    message,
    attachment_ids: list[uuid.UUID],
) -> list[Attachment]:
    """Attach staged uploads to the freshly created message."""
    if not attachment_ids:
        return []
    if len(attachment_ids) > MAX_PER_MESSAGE:
        deny("attachment_limit", 400)
    now = utcnow()
    bound = []
    image_total = 0
    for attachment_id in attachment_ids:
        attachment = db.get(Attachment, attachment_id)
        if attachment is None or attachment.project_id != project_id:
            deny("attachment_not_found", 404)
        if attachment.uploader_participant_id != message.author_participant_id:
            deny("attachment_conflict", 409)
        if attachment.message_id is not None or attachment.expires_at <= now:
            deny("attachment_conflict", 409)
        if attachment.kind == "image":
            image_total += attachment.size_bytes
            if image_total > MAX_IMAGE_TOTAL_BYTES:
                deny("attachment_too_large", 413)
        attachment.message_id = message.id
        attachment.discussion_id = message.discussion_id
        attachment.expires_at = None
        bound.append(attachment)
    db.flush()
    return bound


def for_messages(
    db: Session, message_ids: list[uuid.UUID]
) -> dict[uuid.UUID, list[Attachment]]:
    """Group attachments of the given messages by message id, oldest first."""
    if not message_ids:
        return {}
    rows = db.scalars(select(Attachment).where(
        Attachment.message_id.in_(message_ids)
    ).order_by(Attachment.created_at, Attachment.id))
    grouped: dict[uuid.UUID, list[Attachment]] = {}
    for attachment in rows:
        grouped.setdefault(attachment.message_id, []).append(attachment)
    return grouped


def read_content(attachment: Attachment, settings: Settings) -> bytes:
    """Read the stored payload; a missing file is a hard 404."""
    path = os.path.join(
        settings.attachments_dir, str(attachment.project_id),
        f"{attachment.id}.bin",
    )
    try:
        with open(path, "rb") as handle:
            return handle.read()
    except OSError:
        deny("attachment_not_found", 404)


def public(attachment: Attachment) -> dict:
    """Metadata view for message cards; ``text_content`` stays internal.

    ``text_chars`` lets the client warn about truncation (16 000 characters
    per file) without exposing the text itself.
    """
    return {
        "id": str(attachment.id),
        "filename": attachment.filename,
        "mime": attachment.mime,
        "kind": attachment.kind,
        "size_bytes": attachment.size_bytes,
        "sha256": attachment.sha256,
        "text_chars": len(attachment.text_content) if attachment.kind == "text" else None,
    }


def vision_supported(db, config) -> bool:
    """Whether a model configuration declares image input (vision) support."""
    return bool((getattr(config, "capabilities", None) or {}).get("vision"))


def require_vision_for_images(
    db: Session,
    attachment_ids: list[uuid.UUID],
    target_participant_ids: list[uuid.UUID | None],
) -> None:
    """Refuse a send before the message exists when a model target lacks vision.

    Loaded once per referenced attachment, the check resolves every target
    participant's internal colleague, its active revision and model config.
    A human participant (no colleague row) never triggers the refusal: the
    model is not invoked for them. No other model is ever substituted.
    """

    if not attachment_ids or not target_participant_ids:
        return
    has_images = False
    for attachment_id in dict.fromkeys(attachment_ids):
        attachment = db.get(Attachment, attachment_id)
        if attachment is not None and attachment.kind == "image":
            has_images = True
            break
    if not has_images:
        return
    for participant_id in dict.fromkeys(target_participant_ids):
        if participant_id is None:
            continue
        colleague = db.scalar(
            select(Colleague).where(Colleague.participant_id == participant_id)
        )
        if colleague is None:
            continue
        revision = gateway_service.active_revision(db, colleague.id)
        config = (
            db.get(ModelConfig, revision.model_config_id)
            if revision is not None and revision.model_config_id
            else None
        )
        if not vision_supported(db, config):
            deny("vision_unsupported", 422)


def _attachment_file_id(name: str) -> uuid.UUID | None:
    """Parse the ``<attachment uuid>.bin`` layout; anything else is foreign.

    The canonical string form is required, so bracketed or urn-style spellings
    are treated as foreign names and never deleted.
    """
    if not name.endswith(".bin"):
        return None
    try:
        parsed = uuid.UUID(name[:-len(".bin")])
    except ValueError:
        return None
    return parsed if str(parsed) == name[:-len(".bin")] else None


def purge_expired_all(db: Session, settings: Settings, *, dry_run: bool = False) -> int:
    """Delete expired staged attachments of every project.

    Rows with ``message_id IS NULL`` whose ``expires_at`` has passed lose
    their files and rows, like the per-project lazy purge on upload. With
    ``dry_run`` nothing is deleted and only the number of candidates is
    returned.
    """
    expired = list(db.scalars(select(Attachment).where(
        Attachment.message_id.is_(None),
        Attachment.expires_at <= utcnow(),
    )))
    if dry_run:
        return len(expired)
    for attachment in expired:
        _remove_content(attachment, settings)
        db.delete(attachment)
    if expired:
        db.flush()
    return len(expired)


def count_missing_files(db: Session, settings: Settings) -> int:
    """Rows whose stored file is absent; reported, never deleted."""
    rows = db.execute(select(Attachment.id, Attachment.project_id)).all()
    return sum(
        1 for attachment_id, project_id in rows
        if not os.path.isfile(os.path.join(
            settings.attachments_dir, str(project_id), f"{attachment_id}.bin"))
    )


def purge_orphan_files(db: Session, settings: Settings, *, dry_run: bool = False) -> dict:
    """Delete stored files that no attachment row claims (UX-CHAT-02 E1).

    Only the production layout ``<attachments_dir>/<project uuid>/<attachment
    uuid>.bin`` is scanned. Files named differently, unexpected directories
    and stray entries are counted as ignored and left untouched. A missing
    file for an existing row only raises the ``missing_files`` counter; the
    row itself stays. With ``dry_run`` the disk is scanned but nothing is
    removed.
    """
    removed = 0
    ignored = 0
    root = settings.attachments_dir
    if os.path.isdir(root):
        for entry in os.scandir(root):
            if not entry.is_dir():
                ignored += 1
                continue
            try:
                uuid.UUID(entry.name)
            except ValueError:
                ignored += 1
                continue
            for file_entry in os.scandir(entry.path):
                file_id = (
                    _attachment_file_id(file_entry.name)
                    if file_entry.is_file() else None
                )
                if file_id is None:
                    ignored += 1
                    continue
                if db.get(Attachment, file_id) is not None:
                    continue
                if not dry_run:
                    os.remove(file_entry.path)
                removed += 1
    return {
        "orphans_removed": removed,
        "ignored_files": ignored,
        "missing_files": count_missing_files(db, settings),
        "dry_run": dry_run,
    }
