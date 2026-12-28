"""Shared dependency gate for task start and external claim."""
from sqlalchemy import select, text

from app.models.management import TaskDependency
from app.models.task import Task


def lock_task_inventory(db, project_id):
    """Serialize task numbering and additions to the batch comparison inventory."""
    db.execute(text("SELECT pg_advisory_xact_lock(hashtext(:key))"), {"key": f"tasknum:{project_id}"})


def blocking_predecessors(db, task, *, lock=False):
    query = (select(Task.id, Task.project_id, Task.state, Task.archived_at)
             .join(TaskDependency, TaskDependency.predecessor_id == Task.id)
             .where(TaskDependency.task_id == task.id).order_by(Task.id))
    if lock:
        query = query.with_for_update(read=True, of=Task)
    return [task_id for task_id, project_id, state, archived_at in db.execute(query)
            if project_id != task.project_id or state != "done" or archived_at is not None]
