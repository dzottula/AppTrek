"""Project roles and delegation. Transport selection belongs to delivery."""
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.gateway import Colleague
from app.models.instance_settings import InstanceSettings
from app.models.membership import Membership
from app.models.participant import Participant
from app.models.project import Project
from app.models.project_policy import ProjectPolicy
from app.policy import engine
from app.services import project_lead as lead
from app.services.outbox import record_event
from app.services.stops import check_stop


def notify_change(db: Session, project: Project):
    record_event(db, project_id=project.id, aggregate_type="project",
                 aggregate_id=project.id, event_type="project.management_changed")


def state(db: Session, project: Project, actor: Participant, member: Membership) -> dict:
    policy = engine.latest_policy(db, project.id)
    mode, effective = engine.management_autonomy(policy)
    stopped = check_stop(db, project_id=project.id, participant_id=actor.id)
    active = project.status == "active" and not stopped
    available = set(db.scalars(
        select(Participant.id)
        .join(Membership, Membership.participant_id == Participant.id)
        .outerjoin(Colleague, Colleague.participant_id == Participant.id)
        .where(
            Membership.scope_kind == "project", Membership.scope_id == project.id,
            Membership.archived_at.is_(None), Membership.role.in_(engine.WRITE_ROLES),
            Participant.id.in_([project.lead_id, project.advisor_id]),
            Participant.archived_at.is_(None), Participant.stopped.is_(False),
            (Participant.kind == "human") |
            ((Participant.kind == "ai") & (Colleague.status == "active")),
        )
    ))
    reasons = []
    if not active:
        reasons.append(stopped or "inactive_project")
    for role, who in (("lead", project.lead_id), ("advisor", project.advisor_id)):
        if who not in available:
            reasons.append(f"{role}_unavailable" if who else f"{role}_missing")
    return {
        "lead_id": str(project.lead_id) if project.lead_id else None,
        "lead_version": project.lead_version,
        "advisor_id": str(project.advisor_id) if project.advisor_id else None,
        "advisor_version": project.advisor_version,
        "policy_version": policy.version if policy else 0,
        "mode": mode,
        "effective_autonomy": effective,
        "can_configure": bool(active and member.role == "owner" and actor.kind == "human"),
        "blockers": reasons,
    }


def authorize_change(db: Session, project_id, actor):
    # Take the installation lock before the project row, then check all
    # stop scopes in the policy engine under these locks.
    db.scalar(select(InstanceSettings.id).where(InstanceSettings.id == 1).with_for_update(read=True))
    project = lead.lock_project(db, project_id)
    member = lead.membership(db, project_id, actor.id)
    if not member or member.archived_at or member.role != "owner" or actor.kind != "human":
        lead.deny("management_owner_required")
    result = engine.evaluate(db, action="management.configure", participant=actor,
                             project_id=project_id, membership=member)
    if result.decision != "allow":
        lead.deny(result.reason_code, 409)
    return project, member


def configure(db: Session, project: Project, actor: Participant, change):
    policy = engine.latest_policy(db, project.id)
    if (change.lead_version != project.lead_version
            or change.advisor_version != project.advisor_version
            or change.policy_version != (policy.version if policy else 0)):
        lead.deny("stale_management_settings", 409)
    if change.advisor_id is not None and change.advisor_id == project.lead_id:
        lead.deny("management_role_conflict", 409)
    if change.advisor_id != project.advisor_id:
        if change.advisor_id is not None:
            lead.eligible(db, project.id, change.advisor_id)
        project.advisor_id = change.advisor_id
        project.advisor_version += 1
    mode, _ = engine.management_autonomy(policy)
    if change.mode != mode:
        db.add(ProjectPolicy(
            project_id=project.id, version=change.policy_version + 1,
            created_by=actor.id, merge_policy=policy.merge_policy if policy else "assisted",
            rules={**(policy.rules if policy else {}), "management_autonomy": change.mode},
        ))
    db.flush()
