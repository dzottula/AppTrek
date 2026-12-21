"""Out-of-transaction observations survive a failed business transaction."""
import logging
import re
from datetime import timedelta

from sqlalchemy import delete, select
from sqlalchemy.engine import Connection
from sqlalchemy.orm import Session

from app.models.diagnostics import Observation, PlanLogin
from app.services.auth import utcnow


def observe(db, operation, source, stage, outcome, *, owner=None, project=None,
            provider=None, run=None, code=None, duration=None, status=None):
    if code and not re.fullmatch(r"[a-z][a-z0-9_]{0,79}", code):
        code = "unknown_error"
    try:
        # No foreign keys to rows locked by the caller. No business data is committed here.
        bind = db.get_bind()
        with Session(bind.engine if isinstance(bind, Connection) else bind) as sink, sink.begin():
            sink.add(Observation(operation_id=operation, source=source, stage=stage,
                                 outcome=outcome, owner_id=owner, project_id=project,
                                 provider_id=provider, model_run_id=run, code=code,
                                 duration_ms=min(duration, 2147483647) if duration is not None else None, http_status=status))
    except Exception:
        logging.getLogger("apptrek.diagnostics").warning("observation_unavailable",
                                                        extra={"operation_id": str(operation)})


def prune(db, days):
    for login in db.scalars(select(PlanLogin).where(
            PlanLogin.expires <= utcnow()
    ).limit(100).with_for_update(skip_locked=True)):
        login.credentials = login.pending = login.session_id = login.expires = None
        db.add(Observation(operation_id=login.operation_id, source="auth", stage="callback",
                           outcome="timeout", owner_id=login.owner_id,
                           project_id=login.project_id, code="callback_timeout"))
    ids = select(Observation.id).where(
        Observation.at < utcnow() - timedelta(days=days)
    ).order_by(Observation.at).limit(500)
    db.execute(delete(Observation).where(Observation.id.in_(ids))
               .execution_options(synchronize_session=False))
