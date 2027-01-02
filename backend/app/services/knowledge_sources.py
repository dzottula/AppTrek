"""Typed sources for KNOW-04 knowledge proposals (ТЗ §10).

Every source named by Dasha is validated against the real rows: it must exist,
belong to the project of the run and be accessible for the delegate (the
project owner on whose behalf the assignment runs). Fictional references are
rejected outright. Normalized entries keep identifiers only, so they can be
stored inside the immutable ``document_change`` and later re-resolved for a
viewer without leaking closed content.
"""

from __future__ import annotations

import uuid

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.errors import DomainError
from app.models.collab import Discussion, Message
from app.models.document import Document
from app.models.task import Task
from app.models.work import Approval, SpecRevision, Submission
from app.services import documents as documents_service
from app.services import membership as membership_service

SOURCE_TYPES = (
    "document",
    "document_revision",
    "task",
    "spec_revision",
    "message",
    "discussion",
    "submission",
    "approval",
)

CLOSED_KINDS = frozenset({"management", "strategy", "secretary"})


def _invalid(reason: str = "invalid_source_ref") -> DomainError:
    return DomainError(
        status_code=422,
        reason_code="invalid_source_ref",
        message=f"source reference is not valid: {reason}",
    )


def _closed_channel_access(db: Session, project_id: uuid.UUID, actor_id: uuid.UUID) -> None:
    """The only permitted gate to closed channels (В2, §10)."""

    from app.services import management_chat

    management_chat.access(db, project_id, actor_id)


def _participant_in_project(db: Session, project_id: uuid.UUID, participant_id: uuid.UUID) -> bool:
    return (
        membership_service.active_membership(
            db,
            participant_id=participant_id,
            scope_kind="project",
            scope_id=project_id,
        )
        is not None
    )


def _document_entry(db: Session, project_id: uuid.UUID, document: Document) -> dict:
    latest = documents_service.latest_revision(db, document.id)
    return {
        "type": "document",
        "key": document.key,
        "project_id": str(project_id),
        "document_id": str(document.id),
        "document_revision_id": str(latest.id) if latest else None,
        "revision_number": latest.revision_number if latest else None,
    }


def _document_by_id(db: Session, project_id: uuid.UUID, document_id) -> Document:
    document = documents_service.get_document(db, document_id)
    if document is None or document.project_id != project_id:
        raise _invalid("document does not belong to the project")
    return document


def _task_by_id(db: Session, project_id: uuid.UUID, task_id) -> Task:
    task = db.get(Task, task_id)
    if task is None or task.project_id != project_id:
        raise _invalid("task does not belong to the project")
    return task


def _normalize_one(db: Session, *, project_id: uuid.UUID, delegate_id: uuid.UUID, ref) -> dict:
    if isinstance(ref, str):
        kind, _, value = ref.partition(":")
        if kind == "document" and value:
            ref = {"type": "document", "key": value}
        elif kind == "task" and value:
            ref = {"type": "task", "task_id": value}
        elif kind == "message" and value:
            ref = {"type": "message", "message_id": value}
        else:
            raise _invalid()
    if not isinstance(ref, dict):
        raise _invalid()
    ref_type = ref.get("type")
    if ref_type not in SOURCE_TYPES:
        raise _invalid("unknown source type")

    if ref_type == "document":
        key = ref.get("key")
        if not isinstance(key, str) or not key:
            raise _invalid("document key required")
        document = documents_service.get_document_by_key(
            db, project_id=project_id, key=key
        )
        if document is None:
            raise _invalid("document not found in the project")
        return _document_entry(db, project_id, document)

    if ref_type == "document_revision":
        try:
            document_id = uuid.UUID(str(ref.get("document_id")))
            revision_number = int(ref.get("revision_number"))
        except (TypeError, ValueError):
            raise _invalid("document_id and revision_number required") from None
        document = _document_by_id(db, project_id, document_id)
        revision = documents_service.get_revision(db, document.id, revision_number)
        if revision is None:
            raise _invalid("document revision not found")
        return {
            "type": "document_revision",
            "key": document.key,
            "project_id": str(project_id),
            "document_id": str(document.id),
            "document_revision_id": str(revision.id),
            "revision_number": revision.revision_number,
        }

    if ref_type == "task":
        try:
            task_id = uuid.UUID(str(ref.get("task_id")))
        except (TypeError, ValueError):
            raise _invalid("task_id required") from None
        task = _task_by_id(db, project_id, task_id)
        return {"type": "task", "task_id": str(task.id), "number": task.number}

    if ref_type == "spec_revision":
        spec = None
        spec_revision_id = ref.get("spec_revision_id")
        if spec_revision_id:
            try:
                spec = db.get(SpecRevision, uuid.UUID(str(spec_revision_id)))
            except (TypeError, ValueError):
                raise _invalid("spec_revision_id is not a uuid") from None
            if spec is None:
                raise _invalid("spec revision not found")
            _task_by_id(db, project_id, spec.task_id)
        else:
            try:
                task_id = uuid.UUID(str(ref.get("task_id")))
                number = int(ref.get("number"))
            except (TypeError, ValueError):
                raise _invalid("spec_revision_id or task_id+number required") from None
            task = _task_by_id(db, project_id, task_id)
            spec = db.execute(
                select(SpecRevision).where(
                    SpecRevision.task_id == task.id,
                    SpecRevision.number == number,
                )
            ).scalar_one_or_none()
            if spec is None:
                raise _invalid("spec revision not found")
        return {
            "type": "spec_revision",
            "spec_revision_id": str(spec.id),
            "task_id": str(spec.task_id),
            "number": spec.number,
        }

    if ref_type == "message":
        message = None
        message_id = ref.get("message_id")
        if message_id:
            try:
                message = db.get(Message, uuid.UUID(str(message_id)))
            except (TypeError, ValueError):
                raise _invalid("message_id is not a uuid") from None
        else:
            try:
                discussion_id = uuid.UUID(str(ref.get("discussion_id")))
                number = int(ref.get("number"))
            except (TypeError, ValueError):
                raise _invalid("message_id or discussion_id+number required") from None
            message = db.execute(
                select(Message).where(
                    Message.discussion_id == discussion_id,
                    Message.number == number,
                )
            ).scalar_one_or_none()
        if message is None:
            raise _invalid("message not found")
        discussion = db.get(Discussion, message.discussion_id)
        if discussion is None or discussion.project_id != project_id:
            raise _invalid("message does not belong to the project")
        if message.hidden_at is not None or message.moderated_at is not None:
            raise _invalid("message is hidden or moderated")
        if discussion.kind in CLOSED_KINDS:
            _closed_channel_access(db, project_id, delegate_id)
        elif not _participant_in_project(db, project_id, delegate_id):
            raise _invalid("delegate is not a member of the project")
        return {
            "type": "message",
            "message_id": str(message.id),
            "discussion_id": str(discussion.id),
            "number": message.number,
        }

    if ref_type == "discussion":
        try:
            discussion_id = uuid.UUID(str(ref.get("discussion_id")))
        except (TypeError, ValueError):
            raise _invalid("discussion_id required") from None
        discussion = db.get(Discussion, discussion_id)
        if discussion is None or discussion.project_id != project_id:
            raise _invalid("discussion does not belong to the project")
        if discussion.kind == "ordinary":
            if not _participant_in_project(db, project_id, delegate_id):
                raise _invalid("delegate is not a member of the project")
        elif discussion.kind in CLOSED_KINDS:
            _closed_channel_access(db, project_id, delegate_id)
        else:
            raise _invalid("discussion kind is not a permitted source")
        return {"type": "discussion", "discussion_id": str(discussion.id)}

    if ref_type == "submission":
        try:
            submission = db.get(Submission, uuid.UUID(str(ref.get("submission_id"))))
        except (TypeError, ValueError):
            raise _invalid("submission_id required") from None
        if submission is None:
            raise _invalid("submission not found")
        task = _task_by_id(db, project_id, submission.task_id)
        return {
            "type": "submission",
            "submission_id": str(submission.id),
            "task_id": str(task.id),
            "spec_revision_id": str(submission.spec_revision_id),
        }

    if ref_type == "approval":
        try:
            approval = db.get(Approval, uuid.UUID(str(ref.get("approval_id"))))
        except (TypeError, ValueError):
            raise _invalid("approval_id required") from None
        if approval is None:
            raise _invalid("approval not found")
        task = _task_by_id(db, project_id, approval.task_id)
        return {
            "type": "approval",
            "approval_id": str(approval.id),
            "task_id": str(task.id),
            "decision": approval.decision,
        }

    raise _invalid()


def validate_and_normalize(
    db: Session,
    *,
    project_id: uuid.UUID,
    delegate_id: uuid.UUID,
    refs,
) -> list[dict]:
    """Validate typed source references and return normalized records.

    ``refs`` is a list of typed dicts (or ``task:<uuid>``-style string
    shortcuts). Anything unknown, foreign or inaccessible raises
    ``422 invalid_source_ref``; no fictional references survive (§10).
    """

    if refs is None:
        refs = []
    if not isinstance(refs, list):
        raise _invalid("sources must be a list")
    return [
        _normalize_one(db, project_id=project_id, delegate_id=delegate_id, ref=ref)
        for ref in refs
    ]


def closed_source_refs(db: Session, sources) -> list[dict]:
    """Stored normalized sources, part of which belong to closed channels.

    Returns the entries of type ``message``/``discussion`` whose discussion
    sits on a channel of ``CLOSED_KINDS`` (management, strategy, secretary).
    Entries whose rows no longer exist or were removed (hidden, moderated,
    archived) are skipped: they cannot carry closed content anymore. Used to
    gate the publication of a proposal behind an explicit owner confirmation
    (KNOW-04.2 §5.3).
    """

    closed: list[dict] = []
    for entry in sources or []:
        ref_type = entry.get("type")
        if ref_type == "message":
            message = db.get(Message, entry.get("message_id"))
            if message is None or message.hidden_at is not None or message.moderated_at is not None:
                continue
            discussion = db.get(Discussion, message.discussion_id)
        elif ref_type == "discussion":
            discussion = db.get(Discussion, entry.get("discussion_id"))
        else:
            continue
        if discussion is None or discussion.kind not in CLOSED_KINDS:
            continue
        if getattr(discussion, "archived_at", None) is not None:
            continue
        closed.append(entry)
    return closed


def _id_tail(entry: dict) -> str | None:
    for key in (
        "document_revision_id",
        "document_id",
        "spec_revision_id",
        "message_id",
        "discussion_id",
        "submission_id",
        "approval_id",
        "task_id",
    ):
        value = entry.get(key)
        if isinstance(value, str) and value:
            return value[-8:]
    key = entry.get("key")
    return str(key)[-8:] if isinstance(key, str) and key else None


def _accessible_document(db: Session, project_id: uuid.UUID, viewer_id: uuid.UUID) -> bool:
    return _participant_in_project(db, project_id, viewer_id)


def resolve_for_view(
    db: Session,
    *,
    project_id: uuid.UUID,
    viewer_id: uuid.UUID,
    refs,
) -> list[dict]:
    """Resolve stored source refs for API output.

    Adds a human ``label`` and ``accessible``; an entry that is not accessible
    for the viewer keeps only its type and an id tail, never content, so closed
    material cannot leak through proposals or events (В2).
    """

    resolved: list[dict] = []
    for entry in refs or []:
        ref_type = entry.get("type")
        view: dict = {"type": ref_type, "accessible": False}
        try:
            label = None
            if ref_type in ("document", "document_revision"):
                document = documents_service.get_document_by_key(
                    db, project_id=project_id, key=entry.get("key") or ""
                )
                accessible = (
                    document is not None
                    and _accessible_document(db, project_id, viewer_id)
                )
                if accessible:
                    label = document.title if ref_type == "document" else (
                        f"{document.title} (rev {entry.get('revision_number')})"
                    )
                    view["key"] = document.key
            elif ref_type == "task":
                task = db.get(Task, entry.get("task_id"))
                accessible = (
                    task is not None
                    and task.project_id == project_id
                    and _accessible_document(db, project_id, viewer_id)
                )
                if accessible:
                    label = f"Задача №{task.number}"
                    if task.title:
                        label += f": {task.title}"
                    view["task_id"] = str(task.id)
            elif ref_type == "spec_revision":
                spec = db.get(SpecRevision, entry.get("spec_revision_id"))
                task = db.get(Task, spec.task_id) if spec else None
                accessible = (
                    task is not None
                    and task.project_id == project_id
                    and _accessible_document(db, project_id, viewer_id)
                )
                if accessible:
                    label = f"Ревизия ТЗ №{spec.number} задачи №{task.number}"
                    view["spec_revision_id"] = str(spec.id)
            elif ref_type == "message":
                message = db.get(Message, entry.get("message_id"))
                discussion = (
                    db.get(Discussion, message.discussion_id) if message else None
                )
                accessible = (
                    discussion is not None
                    and discussion.project_id == project_id
                    and message.hidden_at is None
                    and message.moderated_at is None
                )
                if accessible and discussion.kind in CLOSED_KINDS:
                    _closed_channel_access(db, project_id, viewer_id)
                if accessible:
                    label = f"Сообщение №{message.number}"
                    view["message_id"] = str(message.id)
            elif ref_type == "discussion":
                discussion = db.get(Discussion, entry.get("discussion_id"))
                accessible = (
                    discussion is not None
                    and discussion.project_id == project_id
                    and discussion.kind in ("ordinary", *CLOSED_KINDS)
                )
                if accessible and discussion.kind in CLOSED_KINDS:
                    _closed_channel_access(db, project_id, viewer_id)
                if accessible:
                    label = discussion.title
                    view["discussion_id"] = str(discussion.id)
            elif ref_type == "submission":
                submission = db.get(Submission, entry.get("submission_id"))
                task = db.get(Task, submission.task_id) if submission else None
                accessible = (
                    task is not None
                    and task.project_id == project_id
                    and _accessible_document(db, project_id, viewer_id)
                )
                if accessible:
                    label = f"Отправка задачи №{task.number}"
                    view["submission_id"] = str(submission.id)
            elif ref_type == "approval":
                approval = db.get(Approval, entry.get("approval_id"))
                task = db.get(Task, approval.task_id) if approval else None
                accessible = (
                    task is not None
                    and task.project_id == project_id
                    and _accessible_document(db, project_id, viewer_id)
                )
                if accessible:
                    decision_ru = {
                        "approve": "принято",
                        "reject": "отклонено",
                        "changes_requested": "требуются изменения",
                    }.get(approval.decision, approval.decision)
                    label = f"Решение по задаче №{task.number}: {decision_ru}"
                    view["approval_id"] = str(approval.id)
            else:
                accessible = False
        except DomainError:
            accessible = False
            label = None
        if accessible:
            view["accessible"] = True
            view["label"] = label
        else:
            # Inaccessible entries keep only the type and an id tail, so the
            # response cannot disclose closed titles, numbers or bodies.
            tail = _id_tail(entry)
            if tail is not None:
                view["id_tail"] = tail
        resolved.append(view)
    return resolved
