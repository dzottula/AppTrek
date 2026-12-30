"""Project ideas: creation, discussion and explicit consideration outcome.

An idea is an independent entity. It never turns into a task automatically:
only a recorded decision of an authorized participant (project owner/admin or
the project lead) may link an accepted idea to a task of the same project.
All mutations go through the single computed policy engine and leave an audit
record and an outbox event for the project pulse.
"""

import uuid
from collections import defaultdict

from sqlalchemy import func, select, text

from app.core.errors import DomainError
from app.models.idea import ARCHIVED_IDEA_STATUSES, Idea, IdeaDecision, IdeaMessage
from app.models.participant import Participant
from app.models.project import Project
from app.models.task import Task
from app.services import tasks
from app.services.membership import active_membership
from app.services.outbox import record_event

DECISION_STATUSES = ("matured", "accepted", "deferred", "rejected", "discussing")


def _not_found() -> DomainError:
    return DomainError(status_code=404, reason_code="not_found", message="idea not found")


def _conflict(message: str) -> DomainError:
    return DomainError(status_code=409, reason_code="invalid_idea", message=message)


def _forbidden(message: str) -> DomainError:
    return DomainError(status_code=403, reason_code="insufficient_role", message=message)


def _idea_row(db, idea_id, lock: bool = False) -> Idea:
    """Load an idea; ``lock=True`` takes the row lock and refreshes its state.

    The locked read (``SELECT ... FOR UPDATE`` with ``populate_existing``) is
    the serialization point for updates, comments and decisions: the version
    check and the mutation happen on the current committed row, so two
    concurrent writers cannot both pass an ``expected_version`` check.
    """
    if lock:
        idea = db.scalar(
            select(Idea).where(Idea.id == idea_id).with_for_update()
            .execution_options(populate_existing=True)
        )
    else:
        idea = db.get(Idea, idea_id)
    if idea is None:
        raise _not_found()
    return idea


def idea_view(item: Idea, messages: int | None = None, names: dict | None = None) -> dict:
    names = names or {}
    payload = {
        "id": str(item.id),
        "project_id": str(item.project_id),
        "number": item.number,
        "title": item.title,
        "description": item.description,
        "category": item.category,
        "status": item.status,
        "author_id": str(item.author_id),
        "author_name": names.get(item.author_id),
        "linked_task_id": str(item.linked_task_id) if item.linked_task_id else None,
        "decision_note": item.decision_note,
        "decided_by": str(item.decided_by) if item.decided_by else None,
        "decided_by_name": names.get(item.decided_by) if item.decided_by else None,
        "decided_at": item.decided_at.isoformat() if item.decided_at else None,
        "created_at": item.created_at.isoformat(),
        "updated_at": item.updated_at.isoformat(),
        "version": item.version,
    }
    if messages is not None:
        payload["messages_count"] = messages
    return payload


def _names(db, ids) -> dict:
    ids = {item for item in ids if item is not None}
    if not ids:
        return {}
    return {participant_id: name for participant_id, name in db.execute(
        select(Participant.id, Participant.display_name).where(Participant.id.in_(ids))
    )}


def message_view(item: IdeaMessage, names: dict | None = None) -> dict:
    names = names or {}
    return {
        "id": str(item.id),
        "idea_id": str(item.idea_id),
        "author_id": str(item.author_id),
        "author_name": names.get(item.author_id),
        "body": item.body,
        "created_at": item.created_at.isoformat(),
    }


def decision_view(item: IdeaDecision, names: dict | None = None) -> dict:
    names = names or {}
    return {
        "id": str(item.id),
        "idea_id": str(item.idea_id),
        "status": item.status,
        "note": item.note,
        "linked_task_id": str(item.linked_task_id) if item.linked_task_id else None,
        "decided_by": str(item.decided_by),
        "decided_by_name": names.get(item.decided_by),
        "decided_at": item.decided_at.isoformat(),
    }


def _journal(db, *, actor_id, project_id, idea_id, action, event_type, now, details):
    tasks._audit(
        db, action=action, result="allow", actor_id=actor_id, project_id=project_id,
        target_type="idea", target_id=idea_id, request_id=details.get("request_id"),
        ip=details.get("ip"), details={k: v for k, v in details.items()
                                       if k not in ("request_id", "ip")},
    )
    record_event(
        db, aggregate_type="idea", aggregate_id=idea_id, project_id=project_id,
        event_type=event_type, payload={"idea_id": str(idea_id)}, now=now,
    )


def _policy(db, *, action, audit_action, actor, project_id, idea_id, request_id, ip,
            target_type="idea", target_id=None):
    membership = active_membership(
        db, participant_id=actor.id, scope_kind="project", scope_id=project_id,
    )
    return tasks._enforce_policy(
        db, action=action, actor=actor, project_id=project_id, task=None,
        audit_action=audit_action, target_type=target_type,
        target_id=idea_id if target_id is None else target_id,
        request_id=request_id, ip=ip, membership=membership,
    )


def _is_project_lead(db, actor, project: Project) -> bool:
    return project.lead_id is not None and project.lead_id == actor.id


def _role(db, actor, project: Project) -> str:
    membership = active_membership(
        db, participant_id=actor.id, scope_kind="project", scope_id=project.id,
    )
    return membership.role if membership is not None else ""


def _can_decide(db, actor, project: Project) -> bool:
    return _role(db, actor, project) in ("owner", "admin") or _is_project_lead(db, actor, project)


def _can_edit(db, actor, project: Project, idea: Idea) -> bool:
    return idea.author_id == actor.id or _can_decide(db, actor, project)


def lock_idea_inventory(db, project_id):
    """Serialize idea numbering per project."""
    db.execute(
        text("SELECT pg_advisory_xact_lock(hashtext(:key))"),
        {"key": f"ideanum:{project_id}"},
    )


def _active_project(db, project_id) -> Project:
    project = db.get(Project, project_id)
    if project is None:
        raise DomainError(status_code=404, reason_code="not_found", message="project not found")
    return project


def list_ideas(db, project_id) -> dict:
    rows = list(db.scalars(
        select(Idea).where(Idea.project_id == project_id).order_by(Idea.number.desc())
    ))
    counts = defaultdict(int)
    if rows:
        for idea_id, count in db.execute(
            select(IdeaMessage.idea_id, func.count())
            .where(IdeaMessage.idea_id.in_([row.id for row in rows]))
            .group_by(IdeaMessage.idea_id)
        ):
            counts[idea_id] = count
    names = _names(db, [item.author_id for item in rows]
                   + [item.decided_by for item in rows])
    return {
        "ideas": [idea_view(item, counts.get(item.id, 0), names) for item in rows],
        "total": len(rows),
    }


def get_idea(db, idea_id) -> dict:
    idea = _idea_row(db, idea_id)
    messages = list(db.scalars(
        select(IdeaMessage).where(IdeaMessage.idea_id == idea.id)
        .order_by(IdeaMessage.created_at, IdeaMessage.id)
    ))
    decisions = list(db.scalars(
        select(IdeaDecision).where(IdeaDecision.idea_id == idea.id)
        .order_by(IdeaDecision.decided_at, IdeaDecision.id)
    ))
    names = _names(db, [idea.author_id, idea.decided_by]
                   + [item.author_id for item in messages]
                   + [item.decided_by for item in decisions])
    return {
        "idea": idea_view(idea, len(messages), names),
        "messages": [message_view(item, names) for item in messages],
        "decisions": [decision_view(item, names) for item in decisions],
    }


def create_idea(db, *, actor, project_id, values, now, request_id, ip) -> Idea:
    project = _active_project(db, project_id)
    tasks.require_project_access(db, actor_id=actor.id, project_id=project_id)
    _policy(db, action="idea.create", audit_action="idea.create", actor=actor,
            project_id=project_id, idea_id=project_id, request_id=request_id, ip=ip,
            target_type="project")
    if project.status == "archived":
        raise _conflict("project is archived")
    lock_idea_inventory(db, project_id)
    max_number = db.execute(
        select(func.max(Idea.number)).where(Idea.project_id == project_id)
    ).scalar() or 0
    idea = Idea(
        id=uuid.uuid4(), project_id=project_id, number=max_number + 1,
        title=values["title"], description=values.get("description"),
        category=values.get("category"), status="new",
        author_id=actor.id, version=1, created_at=now, updated_at=now,
    )
    db.add(idea)
    db.flush()
    _journal(db, actor_id=actor.id, project_id=project_id, idea_id=idea.id,
             action="idea.created", event_type="idea.created", now=now,
             details={"request_id": request_id, "ip": ip, "number": idea.number})
    return idea


def update_idea(db, *, actor, idea_id, expected_version, values, now, request_id, ip) -> Idea:
    idea = _idea_row(db, idea_id)
    project = _active_project(db, idea.project_id)
    tasks.require_project_access(db, actor_id=actor.id, project_id=project.id)
    _policy(db, action="idea.edit", audit_action="idea.edit", actor=actor,
            project_id=project.id, idea_id=idea.id, request_id=request_id, ip=ip)
    if project.status == "archived":
        raise _conflict("project is archived")
    if not _can_edit(db, actor, project, idea):
        raise _forbidden("only the author, project owner or lead may edit the idea")
    idea = _idea_row(db, idea_id, lock=True)
    if idea.status == "accepted":
        raise DomainError(
            status_code=409, reason_code="idea_accepted_readonly",
            message="an accepted idea can be edited only after returning it to consideration",
        )
    if idea.version != expected_version:
        raise tasks._stale_version()
    for field, value in values.items():
        setattr(idea, field, value)
    idea.version += 1
    idea.updated_at = now
    _journal(db, actor_id=actor.id, project_id=project.id, idea_id=idea.id,
             action="idea.updated", event_type="idea.updated", now=now,
             details={"request_id": request_id, "ip": ip, "fields": sorted(values)})
    return idea


def add_message(db, *, actor, idea_id, body, now, request_id, ip) -> IdeaMessage:
    idea = _idea_row(db, idea_id)
    project = _active_project(db, idea.project_id)
    tasks.require_project_access(db, actor_id=actor.id, project_id=project.id)
    _policy(db, action="idea.comment", audit_action="idea.comment", actor=actor,
            project_id=project.id, idea_id=idea.id, request_id=request_id, ip=ip)
    if project.status == "archived":
        raise _conflict("project is archived")
    # Блокировка строки сериализует первый комментарий с решениями: переход
    # «Новая» → «Обсуждается» и инкремент версии видны следующему писателю.
    idea = _idea_row(db, idea_id, lock=True)
    item = IdeaMessage(
        id=uuid.uuid4(), idea_id=idea.id, author_id=actor.id, body=body, created_at=now,
    )
    db.add(item)
    # Первый комментарий переводит идею из «Новая» в «Обсуждается».
    if idea.status == "new":
        idea.status = "discussing"
        idea.version += 1
        idea.updated_at = now
        _journal(db, actor_id=actor.id, project_id=project.id, idea_id=idea.id,
                 action="idea.started_discussion", event_type="idea.updated", now=now,
                 details={"request_id": request_id, "ip": ip})
    db.flush()
    _journal(db, actor_id=actor.id, project_id=project.id, idea_id=idea.id,
             action="idea.commented", event_type="idea.commented", now=now,
             details={"request_id": request_id, "ip": ip, "message_id": str(item.id)})
    return item


def decide_idea(db, *, actor, idea_id, expected_version, status, note, linked_task_id,
                now, request_id, ip) -> Idea:
    idea = _idea_row(db, idea_id)
    project = _active_project(db, idea.project_id)
    tasks.require_project_access(db, actor_id=actor.id, project_id=project.id)
    _policy(db, action="idea.decide", audit_action="idea.decision", actor=actor,
            project_id=project.id, idea_id=idea.id, request_id=request_id, ip=ip)
    if project.status == "archived":
        raise _conflict("project is archived")
    if not _can_decide(db, actor, project):
        raise _forbidden("only the project owner, admin or lead may record a decision")
    if status not in DECISION_STATUSES:
        raise DomainError(status_code=422, reason_code="invalid_idea_status",
                          message="unsupported idea decision status")
    idea = _idea_row(db, idea_id, lock=True)
    if idea.version != expected_version:
        raise tasks._stale_version()
    note = (note or "").strip() or None
    if status in ARCHIVED_IDEA_STATUSES and not note:
        raise DomainError(status_code=422, reason_code="idea_decision_note_required",
                          message="a deferred or rejected idea requires a reason")
    if linked_task_id is not None:
        if status != "accepted":
            raise DomainError(status_code=422, reason_code="idea_link_requires_acceptance",
                              message="a task may be linked only to an accepted idea")
        task = db.get(Task, linked_task_id)
        if task is None or task.project_id != project.id:
            raise _conflict("linked task must belong to the same project")
    idea.status = status
    idea.linked_task_id = linked_task_id if linked_task_id is not None else (
        idea.linked_task_id if status == "accepted" else None
    )
    if note is not None or status in ARCHIVED_IDEA_STATUSES:
        idea.decision_note = note
    idea.decided_by = actor.id
    idea.decided_at = now
    idea.version += 1
    idea.updated_at = now
    # Каждое решение остаётся в append-only истории вместе со своим основанием
    # и связью задачи, даже после возврата идеи на рассмотрение.
    db.add(IdeaDecision(
        id=uuid.uuid4(), idea_id=idea.id, status=status, note=note,
        linked_task_id=idea.linked_task_id, decided_by=actor.id, decided_at=now,
    ))
    db.flush()
    _journal(db, actor_id=actor.id, project_id=project.id, idea_id=idea.id,
             action="idea.decided", event_type="idea.decided", now=now,
             details={"request_id": request_id, "ip": ip, "status": status,
                      "linked_task_id": str(idea.linked_task_id) if idea.linked_task_id else None})
    return idea
