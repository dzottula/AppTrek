"""Project directions and task structure, independent of lifecycle transitions."""

import re
from collections import defaultdict
from uuid import UUID

from sqlalchemy import select

from app.core.errors import DomainError
from app.models.management import ManagementWork, StageTask, TaskDependency
from app.models.project import Project
from app.models.structure import DIRECTION_CODE_PATTERN, Direction, TaskLink
from app.models.task import Task
from app.models.work import Assignment, AssignmentBlocker
from app.services import plan_versions, tasks
from app.services.outbox import record_event
from app.services.task_dependencies import lock_task_inventory


def project_row(db, model, project_id, row_id):
    row = db.scalar(select(model).where(model.project_id == project_id, model.id == row_id))
    if row is None:
        raise DomainError(status_code=404, reason_code="not_found", message="project item not found")
    return row


def conflict(message):
    return DomainError(status_code=409, reason_code="invalid_structure", message=message)


def direction_view(item):
    return {
        "id": str(item.id), "project_id": str(item.project_id), "code": item.code,
        "name": item.name, "description": item.description, "state": item.state,
        "created_at": item.created_at.isoformat(), "created_by": str(item.created_by),
        "origin_task_id": str(item.origin_task_id) if item.origin_task_id else None,
        "version": item.version,
    }


def _journal(db, actor, project_id, target, kind, now, request_id, ip, details):
    aggregate = "direction" if isinstance(target, Direction) else "task"
    tasks._audit(
        db, action=f"{aggregate}.{kind}", result="allow", actor_id=actor.id,
        project_id=project_id, target_type=aggregate, target_id=target.id,
        request_id=request_id, ip=ip, details=details,
    )
    record_event(
        db, aggregate_type=aggregate, aggregate_id=target.id, project_id=project_id,
        event_type=f"{aggregate}.{kind}", payload={f"{aggregate}_id": str(target.id)}, now=now,
    )


def save_direction(db, *, actor, project_id, values, now, request_id, ip,
                   direction_id=None, expected_version=None, lock=True, check_policy=True):
    tasks.require_project_access(db, actor_id=actor.id, project_id=project_id)
    if check_policy:
        tasks._enforce_policy(
            db, action="create_task", actor=actor, project_id=project_id, task=None,
            audit_action="direction.write", target_type="project", target_id=project_id,
            request_id=request_id, ip=ip,
        )
    if lock:
        lock_task_inventory(db, project_id)
    if db.get(Project, project_id).status == "archived":
        raise conflict("project is archived")
    if values.get("origin_task_id"):
        project_row(db, Task, project_id, values["origin_task_id"])
    item = None if direction_id is None else project_row(db, Direction, project_id, direction_id)
    if item is not None and item.version != expected_version:
        raise tasks._stale_version()
    if "code" in values:
        if not re.fullmatch(DIRECTION_CODE_PATTERN, values["code"]):
            raise DomainError(status_code=422, reason_code="invalid_direction_code",
                              message="direction code must contain 1–16 letters, digits, hyphens or underscores and start with a letter")
        duplicate = db.scalar(select(Direction.id).where(
            Direction.project_id == project_id, Direction.code == values["code"],
        ))
        if duplicate is not None and duplicate != direction_id:
            raise conflict("direction code already exists")
    if item is None:
        item = Direction(project_id=project_id, created_by=actor.id, **values)
        db.add(item)
    else:
        for field, value in values.items():
            setattr(item, field, value)
        item.version += 1
        item.updated_at = now
    db.flush()
    _journal(db, actor, project_id, item, "created" if direction_id is None else "changed",
             now, request_id, ip, {"fields": sorted(values)})
    return item


def check_placement(db, project_id, task_id, direction_id, parent_id):
    if direction_id is not None:
        direction = project_row(db, Direction, project_id, direction_id)
        if direction.state == "archived":
            raise conflict("direction is archived")
    if parent_id is None:
        return
    parent = project_row(db, Task, project_id, parent_id)
    if parent.archived_at is not None or parent.direction_id != direction_id:
        raise conflict("parent must be an unarchived task in the same direction")
    seen = {task_id}
    ancestor = parent
    while ancestor is not None:
        if ancestor.id in seen:
            raise conflict("parent relationship would form a cycle")
        seen.add(ancestor.id)
        ancestor = (
            project_row(db, Task, project_id, ancestor.parent_task_id)
            if ancestor.parent_task_id is not None else None
        )


def _locked_task(db, actor, task_id, expected_version, now, request_id, ip, *, commit_denial=True):
    task, membership = tasks._load_task(db, actor=actor, task_id=task_id, lock=False)
    tasks._enforce_policy(
        db, action="patch_task", actor=actor, project_id=task.project_id, task=task,
        audit_action="task.structure", target_type="task", target_id=task.id,
        request_id=request_id, ip=ip, membership=membership, commit_denial=commit_denial,
    )
    lock_task_inventory(db, task.project_id)
    task, _ = tasks._load_task(db, actor=actor, task_id=task_id, lock=True)
    if task.version != expected_version:
        raise tasks._stale_version()
    if task.archived_at is not None or db.get(Project, task.project_id).status == "archived":
        raise conflict("task or project is archived")
    return task


def _changed(db, actor, task, kind, now, request_id, ip, details):
    before = task.version
    task.version += 1
    task.updated_at = now
    tasks._record_event(
        db, task=task, from_state=task.state, to_state=task.state, command=kind,
        actor_id=actor.id, version_before=before, version_after=task.version, now=now,
    )
    _journal(db, actor, task.project_id, task, kind, now, request_id, ip, details)


def move_task(db, *, actor, task_id, expected_version, direction_id, parent_task_id,
              move_subtree, now, request_id, ip):
    task = _locked_task(db, actor, task_id, expected_version, now, request_id, ip)
    if (task.direction_id, task.parent_task_id) == (direction_id, parent_task_id):
        return task
    check_placement(db, task.project_id, task.id, direction_id, parent_task_id)
    if task.direction_id != direction_id:
        children = defaultdict(list)
        for child_id, parent_id in db.execute(select(Task.id, Task.parent_task_id).where(
            Task.project_id == task.project_id, Task.parent_task_id.is_not(None),
        )):
            children[parent_id].append(child_id)
        descendants = list(children[task.id])
        if descendants and not move_subtree:
            raise conflict("confirm moving the subtree or move the child tasks first")
        for child_id in descendants:
            descendants.extend(children[child_id])
        if descendants:
            rows = db.scalars(select(Task).where(Task.id.in_(descendants)).order_by(Task.id)
                              .with_for_update().execution_options(populate_existing=True))
            for child in rows:
                child.direction_id = direction_id
                _changed(db, actor, child, "structure_changed", now, request_id, ip,
                         {"direction_id": str(direction_id) if direction_id else None})
    task.direction_id = direction_id
    task.parent_task_id = parent_task_id
    _changed(db, actor, task, "structure_changed", now, request_id, ip, {
        "direction_id": str(direction_id) if direction_id else None,
        "parent_task_id": str(parent_task_id) if parent_task_id else None,
    })
    return task


def dependency_cycle(db, task_id, predecessor_id):
    pending = [predecessor_id]
    seen = set()
    while pending:
        current = pending.pop()
        if current == task_id:
            return True
        if current in seen:
            continue
        seen.add(current)
        pending.extend(db.scalars(select(TaskDependency.predecessor_id).where(
            TaskDependency.task_id == current,
        )))
    return False


def add_semantic_link(db, project_id, task_id, target_id, kind, actor_id):
    if kind == "related":
        task_id, target_id = sorted((task_id, target_id))
    link = db.scalar(select(TaskLink).where(
        TaskLink.source_task_id == task_id, TaskLink.target_task_id == target_id,
        TaskLink.kind == kind,
    ))
    if link:
        raise conflict("link already exists")
    db.add(TaskLink(project_id=project_id, source_task_id=task_id,
                    target_task_id=target_id, kind=kind, created_by=actor_id))


def change_link(db, *, actor, task_id, expected_version, target_task_id, kind, remove,
                now, request_id, ip, commit_denial=True):
    task = _locked_task(db, actor, task_id, expected_version, now, request_id, ip,
                        commit_denial=commit_denial)
    if target_task_id == task_id:
        raise conflict("a task cannot link to itself")
    target = project_row(db, Task, task.project_id, target_task_id)
    if kind == "dependency":
        edge = db.get(TaskDependency, (task.id, target.id))
        if remove:
            if edge is None:
                return task
            db.delete(edge)
        else:
            if edge is not None:
                raise conflict("dependency already exists")
            if target.archived_at is not None:
                raise conflict("predecessor is archived")
            if dependency_cycle(db, task.id, target.id):
                raise conflict("dependency would form a cycle")
            db.add(TaskDependency(task_id=task.id, predecessor_id=target.id, created_by=actor.id))
    elif not remove:
        add_semantic_link(db, task.project_id, task.id, target.id, kind, actor.id)
    else:
        source_id, target_id = sorted((task.id, target.id)) if kind == "related" else (task.id, target.id)
        link = db.scalar(select(TaskLink).where(
            TaskLink.source_task_id == source_id, TaskLink.target_task_id == target_id,
            TaskLink.kind == kind,
        ))
        if link is None:
            return task
        db.delete(link)
    _changed(db, actor, task, "links_changed", now, request_id, ip, {
        "target_task_id": str(target.id), "kind": kind, "removed": remove,
    })
    return task


def project_structure(db, project_id, actor_id):
    directions = list(db.scalars(select(Direction).where(Direction.project_id == project_id)
                                 .order_by(Direction.code)))
    task_rows = list(db.scalars(select(Task).where(Task.project_id == project_id).order_by(Task.number)))
    rows = {task.id: task for task in task_rows}
    dependencies = defaultdict(list)
    dependents = defaultdict(list)
    for task_id, predecessor in db.execute(select(TaskDependency.task_id, TaskDependency.predecessor_id)
                                           .where(TaskDependency.task_id.in_(rows))):
        if predecessor in rows:
            dependencies[task_id].append(str(predecessor))
            dependents[predecessor].append(str(task_id))
    blocked = {task_id for task_id, predecessors in dependencies.items()
               if any(rows[UUID(item)].state != "done" or rows[UUID(item)].archived_at is not None
                      for item in predecessors)}
    blocked.update(db.scalars(select(Assignment.task_id).join(AssignmentBlocker)
                              .where(Assignment.task_id.in_(rows), Assignment.released_at.is_(None),
                                     AssignmentBlocker.resolved_at.is_(None))))
    blocked = {task_id for task_id in blocked
               if rows[task_id].archived_at is None and rows[task_id].state != "done"}
    links = defaultdict(list)
    for item in db.scalars(select(TaskLink).where(TaskLink.project_id == project_id)):
        if item.source_task_id in rows and item.target_task_id in rows:
            links[item.source_task_id].append({
                "kind": item.kind, "task_id": str(item.target_task_id), "incoming": False,
            })
            links[item.target_task_id].append({
                "kind": item.kind, "task_id": str(item.source_task_id), "incoming": True,
            })
    stages = defaultdict(list)
    plan = None
    project = db.get(Project, project_id)
    if actor_id is not None and actor_id in (project.owner_participant_id, project.lead_id):
        progress, revision = plan_versions.base(db, project_id)
        if revision is not None:
            names = {item["stage_id"]: item["goal"] for item in plan_versions.ordered(revision.content)}
            plan = {"total": len(names), "completed": len(progress.completed)}
            for task_id, stage_id in db.execute(
                select(ManagementWork.task_id, StageTask.stage_id).join(
                    StageTask, StageTask.work_id == ManagementWork.id,
                ).where(StageTask.revision_id == revision.id, ManagementWork.task_id.in_(rows))
            ):
                if str(stage_id) in names:
                    stages[task_id].append({"id": str(stage_id), "title": names[str(stage_id)]})
    counts = defaultdict(lambda: {"total": 0, "done": 0, "in_progress": 0, "blocked": 0})
    for task in task_rows:
        if task.archived_at is None:
            data = counts[task.direction_id]
            data["total"] += 1
            data["done"] += task.state == "done"
            data["in_progress"] += task.state == "in_progress"
            data["blocked"] += task.id in blocked
    return {
        "directions": [{**direction_view(item), **counts[item.id]} for item in directions],
        "unassigned": counts[None],
        "tasks": [
            {
                "id": str(item.id), "number": item.number, "title": item.title,
                "state": item.state, "archived": item.archived_at is not None,
                "priority": item.priority,
                "assignee_participant_id": str(item.assignee_participant_id) if item.assignee_participant_id else None,
                "direction_id": str(item.direction_id) if item.direction_id else None,
                "parent_task_id": str(item.parent_task_id) if item.parent_task_id else None,
                "blocked": item.id in blocked, "dependencies": dependencies[item.id],
                "dependents": dependents[item.id], "links": links[item.id],
                "stages": stages[item.id],
            }
            for item in task_rows
        ],
        "plan": plan,
    }
