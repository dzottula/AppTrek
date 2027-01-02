"""Stop-switch checks shared by the runtime and command handlers.

A stop is checked right before each irreversible or externally visible step,
never only once at the start of a long operation. The checks read plain columns
through ``select`` so they bypass the identity map and observe a stop that
another transaction committed mid-turn.
"""

from __future__ import annotations

import uuid

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.colleague_runtime import ColleagueRunStop
from app.models.instance_settings import InstanceSettings
from app.models.participant import Participant
from app.models.project import Project


def check_stop(
    db: Session,
    *,
    project_id: uuid.UUID,
    participant_id: uuid.UUID | None = None,
    lock: bool = False,
) -> str | None:
    """Return the engaged stop reason, or ``None``.

    With ``lock=True`` the stop rows are locked for the duration of the caller's
    transaction, so a concurrent stop cannot commit between this check and the
    side effect performed immediately afterwards. Locks are taken in the fixed
    order installation → project → participant, matching the policy engine.

    DOG-01.5 (H2): the canonical lock order for every operation that touches
    assignments is installation → project → Colleague → Participant → Task →
    Assignment. The stop rows must therefore be locked BEFORE the task and
    assignment rows (see ``harness.load_assignment`` and ``tasks.run_command``),
    and lifecycle operations lock the project rows (lead guard) before the
    colleague/participant rows (see ``participants.archive_participant``).
    """

    installation = select(InstanceSettings.stopped_all).where(
        InstanceSettings.id == 1
    )
    project = select(Project.stopped).where(Project.id == project_id)
    participant = (
        select(Participant.stopped).where(Participant.id == participant_id)
        if participant_id is not None
        else None
    )
    if lock:
        installation = installation.with_for_update(read=True)
        project = project.with_for_update(read=True)
        if participant is not None:
            participant = participant.with_for_update(read=True)
    stopped_all = db.execute(installation).scalar_one_or_none()
    if stopped_all:
        return "stopped_installation"
    project_stopped = db.execute(project).scalar_one_or_none()
    if project_stopped is None:
        return "project_not_found"
    if project_stopped:
        return "stopped_project"
    if participant is not None:
        participant_stopped = db.execute(participant).scalar_one_or_none()
        if participant_stopped:
            return "stopped_participant"
    return None


def check_run_stop(db: Session, run_id: uuid.UUID, *, lock: bool = False) -> str | None:
    """KNOW-04.2 F1: per-run stop switch of the secretary channel.

    Plain SELECT (``read=True`` under ``lock``), so it bypasses the identity
    map and sees a stop another transaction (the stop endpoint) committed
    mid-turn. The switch row has no FK, so its insert never waits on the
    worker's ``colleague_run`` FOR UPDATE lock.
    """
    stmt = select(ColleagueRunStop.run_id).where(ColleagueRunStop.run_id == run_id)
    if lock:
        stmt = stmt.with_for_update(read=True)
    return (
        "turn_stopped"
        if db.execute(stmt).scalar_one_or_none() is not None
        else None
    )
