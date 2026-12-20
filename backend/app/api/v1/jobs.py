"""Instance-admin job inspection (read-only).

There is deliberately no endpoint to execute or claim a job: only the external
worker drives the queue, and completion is fenced by the lease it holds.
"""

from __future__ import annotations

import uuid

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import Principal, enforce_scope, get_db, get_principal
from app.api.v1.serializers import job_dict
from app.models.pipeline import Job
from app.services.membership import is_instance_admin

router = APIRouter()


def _require_admin(db: Session, principal: Principal) -> None:
    if not is_instance_admin(db, principal.participant_id):
        raise HTTPException(
            status_code=403, detail="instance administrator role required"
        )


@router.get("/jobs")
def list_jobs(
    status: str | None = Query(
        default=None, pattern="^(pending|running|succeeded|failed)$"
    ),
    limit: int = Query(default=50, ge=1, le=200),
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "jobs:read")
    _require_admin(db, principal)
    stmt = select(Job).order_by(Job.created_at.desc(), Job.id).limit(limit)
    if status is not None:
        stmt = stmt.where(Job.status == status)
    jobs = list(db.execute(stmt).scalars())
    return {"jobs": [job_dict(job) for job in jobs]}


@router.get("/jobs/{job_id}")
def get_job(
    job_id: uuid.UUID,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "jobs:read")
    _require_admin(db, principal)
    job = db.get(Job, job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="job not found")
    return {"job": job_dict(job)}
