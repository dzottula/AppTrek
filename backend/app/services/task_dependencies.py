"""Shared dependency gate for task start and external claim."""
from sqlalchemy import select

from app.models.management import TaskDependency
from app.models.task import Task


def blocking_predecessors(db, task, *, lock=False):
    query = (select(Task.id, Task.project_id, Task.state, Task.archived_at)
             .join(TaskDependency, TaskDependency.predecessor_id == Task.id)
             .where(TaskDependency.task_id == task.id).order_by(Task.id))
    if lock:
        query = query.with_for_update(read=True, of=Task)
    return [task_id for task_id, project_id, state, archived_at in db.execute(query)
            if project_id != task.project_id or state != "done" or archived_at is not None]
