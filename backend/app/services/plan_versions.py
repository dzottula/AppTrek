"""Version, review and advance a consulted plan under the project lock."""
import hashlib
import json
import uuid

from sqlalchemy import exists, func, select
from sqlalchemy.orm import aliased

from app.core.errors import DomainError
from app.models.management import ManagementConsultation, ManagementDecision, PlanProgress, PlanRevision
from app.models.participant import Participant
from app.models.task import Task
from app.models.work import Evidence
from app.policy import engine
from app.services.audit import record_audit
from app.services.management import notify_change
from app.services.management_chat import deny
from app.services.stops import check_stop


def digest(value):
    encoded = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(encoded.encode()).hexdigest()


def base(db, project_id):
    progress = db.get(PlanProgress, project_id, populate_existing=True)
    revision = db.get(PlanRevision, progress.revision_id) if progress else None
    return progress, revision


def ordered(content):
    return sorted(content["stages"], key=lambda stage: stage["order"])


def propose(db, project, consultation):
    progress, parent = base(db, project.id)
    snapshot = consultation.context_snapshot
    if (parent.number if parent else 0) != consultation.base_plan_version:
        deny("stale_plan_base")
    if snapshot.get("base_progress_version", 0) != (progress.version if progress else 0):
        deny("stale_plan_progress")
    plan = consultation.final["payload"]["plan"]
    stages = []
    permitted = {s["stage_id"] for s in parent.content["stages"]} if parent else set()
    retained = set()
    for stage in ordered(plan):
        stage_id = stage.get("stage_id")
        if stage_id:
            if stage_id not in permitted or stage_id in retained:
                deny("invalid_retained_stage")
            retained.add(stage_id)
        stages.append({**stage, "stage_id": stage_id or str(uuid.uuid4())})
    content = {**plan, "stages": stages}
    number = db.scalar(select(func.max(PlanRevision.number)).where(PlanRevision.project_id == project.id)) or 0
    subject = {"base": str(parent.id) if parent else None, "progress": snapshot.get("base_progress_version", 0),
               "consultation": str(consultation.id), "consultation_hash": consultation.proposal_hash,
               "content": content}
    row = PlanRevision(project_id=project.id, consultation_id=consultation.id,
                       parent_id=parent.id if parent else None, number=number + 1,
                       content=content, digest=digest(subject))
    completed = retained_progress(parent, row, progress)
    check_window([s for s in stages if s["stage_id"] not in completed])
    db.add(row)
    db.flush()
    actor = db.get(Participant, consultation.lead_id)
    if gate(db, project, actor, "activate", risk(row, parent), owner=False).decision == "allow":
        decide(db, project, row, actor, False, "approve", "Consulted plan under project delegation")
    return row


def decision(db, revision, operation):
    return db.scalar(select(ManagementDecision).where(
        ManagementDecision.revision_id == revision.id, ManagementDecision.operation == operation
    ).order_by(ManagementDecision.progress_version.desc()).limit(1))


def latest_feedback(db, project_id):
    latest = db.scalar(select(PlanRevision).where(PlanRevision.project_id == project_id)
                       .order_by(PlanRevision.number.desc()).limit(1))
    previous = decision(db, latest, "activate") if latest else None
    if previous and previous.outcome == "request_changes":
        return {"revision_id": str(latest.id), "decision_id": str(previous.id), "reason": previous.reason}
    return None


def risk(revision, parent):
    if parent is None:
        return "low"
    prior = {stage["stage_id"] for stage in parent.content["stages"]}
    after = {stage["stage_id"] for stage in revision.content["stages"]}
    return "high" if prior - after else "medium"


def gate(db, project, actor, operation, risk_level, *, owner):
    return engine.evaluate(db, action=f"management.{operation}", participant=actor,
                           project_id=project.id, management_risk=risk_level,
                           human_approval=owner, owner_action=owner)


def require_running(db, project, actor):
    reason = check_stop(db, project_id=project.id, participant_id=actor.id, lock=True)
    if reason:
        deny(reason)


def facts(db, project, policy, risk_level):
    current = engine.latest_policy(db, project.id)
    _, mode = engine.management_autonomy(current)
    return {"project_id": str(project.id), "policy_version": current.version if current else 0,
            "lead_version": project.lead_version, "advisor_version": project.advisor_version,
            "autonomy": mode, "risk": risk_level, "policy": policy.decision,
            "policy_reason": policy.reason_code}


def record(db, project, revision, actor, operation, outcome, version, subject_hash, reason, details):
    log = ManagementDecision(revision_id=revision.id, actor_id=actor.id, operation=operation,
                             outcome=outcome, progress_version=version, subject_hash=subject_hash,
                             facts=details, reason=reason)
    db.add(log)
    db.flush()
    record_audit(db, action=f"management.{operation}", result="allow", actor_participant_id=actor.id,
                 project_id=project.id, target_type="management_decision", target_id=str(log.id))
    notify_change(db, project)


def predecessor_ids(content, stage):
    ids = {item["ref"]: item["stage_id"] for item in content["stages"]}
    return {ids[edge["from"]] for edge in content["edges"] if edge["to"] == stage["ref"]}


def check_window(remaining):
    if any(item["detail"] != "detailed" for item in remaining[:2]):
        deny("plan_window_needs_detail")
    if remaining and any(item["detail"] != "outline" for item in remaining[2:]):
        deny("plan_window_too_detailed")


def retained_progress(parent, revision, progress, *, db=None, project=None):
    if parent is None or progress is None:
        return {}
    previous = {s["stage_id"]: s for s in parent.content["stages"]}
    retained = {}
    for stage in ordered(revision.content):
        sid = stage["stage_id"]
        old = previous.get(sid, {})
        same = all(old.get(key) == stage[key] for key in ("goal", "outcomes", "exit_criteria"))
        if (same and sid in progress.completed and predecessor_ids(revision.content, stage) <= retained.keys()
                and predecessor_ids(revision.content, stage) == predecessor_ids(parent.content, old)):
            proof = progress.completed[sid]
            if db is not None:
                try:
                    verified_evidence(db, project, stage, {key: uuid.UUID(value) for key, value in proof.items()})
                except DomainError:
                    continue
            retained[sid] = proof
    return retained


def decide(db, project, revision, actor, owner, outcome, reason):
    from app.services.management_plan import stop_versions

    if decision(db, revision, "activate"):
        deny("plan_already_decided")
    progress, parent = base(db, project.id)
    consultation = db.get(ManagementConsultation, revision.consultation_id)
    version = progress.version if progress else 0
    if (revision.parent_id != (parent.id if parent else None)
            or consultation.context_snapshot.get("base_progress_version", 0) != version):
        deny("stale_plan_base")
    if project.status != "active":
        deny("inactive_project")
    require_running(db, project, actor)
    if outcome == "approve":
        stop_versions(db, consultation, project)
    elif not owner:
        deny("management_owner_required", 403)
    risk_level = risk(revision, parent)
    is_approval = outcome == "approve"
    policy = gate(db, project, actor, "activate" if is_approval else "decide", risk_level, owner=owner)
    if policy.decision != "allow":
        deny(policy.reason_code)
    details = facts(db, project, policy, risk_level)
    if is_approval:
        from app.services.task_batches import carry_stage_links, invalidate_open

        completed = retained_progress(parent, revision, progress, db=db, project=project)
        remaining = [s for s in ordered(revision.content) if s["stage_id"] not in completed]
        check_window(remaining)
        if remaining and not predecessor_ids(revision.content, remaining[0]) <= completed.keys():
            deny("plan_stage_dependencies_open")
        if progress is None:
            progress = PlanProgress(project_id=project.id)
            db.add(progress)
        progress.revision_id = revision.id
        progress.current_stage_id = uuid.UUID(remaining[0]["stage_id"]) if remaining else None
        progress.version = version + 1
        progress.completed = completed
        carry_stage_links(db, parent, revision)
        invalidate_open(db, project.id)
    record(db, project, revision, actor, "activate", outcome, version, revision.digest, reason, details)


def verified_evidence(db, project, stage, proof):
    criteria = stage["exit_criteria"]
    if len(set(criteria)) != len(criteria) or set(proof) != set(criteria) or len(set(proof.values())) != len(proof):
        deny("plan_stage_evidence_required")
    successor = aliased(Evidence)
    for criterion, evidence_id in sorted(proof.items()):
        evidence = db.scalar(select(Evidence).join(Task, Task.id == Evidence.task_id).where(
            Evidence.id == evidence_id, Task.project_id == project.id, Task.archived_at.is_(None),
            Task.state == "done", Evidence.status == "passed", Evidence.criterion == criterion,
            ~exists(select(successor.id).where(successor.supersedes_id == Evidence.id)),
        ).with_for_update(read=True, of=Task))
        if evidence is None:
            deny("plan_stage_evidence_invalid")
    return {criterion: str(evidence_id) for criterion, evidence_id in proof.items()}


def advance(db, project, revision, progress, actor, owner, stage_id, proof, reason, next_detail):
    from app.services.task_batches import check_stage_complete, invalidate_open

    if project.status != "active":
        deny("inactive_project")
    require_running(db, project, actor)
    if progress.current_stage_id != stage_id:
        deny("stale_plan_progress")
    remaining = [s for s in ordered(revision.content) if s["stage_id"] not in progress.completed]
    stage = next(s for s in remaining if s["stage_id"] == str(stage_id))
    if not predecessor_ids(revision.content, stage) <= progress.completed.keys():
        deny("plan_stage_dependencies_open")
    policy = gate(db, project, actor, "advance", "low", owner=owner)
    if policy.decision != "allow":
        deny(policy.reason_code)
    check_stage_complete(db, revision, stage_id)
    verified = verified_evidence(db, project, stage, proof)
    following = [s for s in remaining if s is not stage]
    previous = decision(db, revision, "advance")
    window = dict(previous.facts.get("window", {})) if previous else {}
    new_detail_stage = following[1] if len(following) > 1 else None
    if new_detail_stage and new_detail_stage["detail"] == "outline":
        if not next_detail:
            deny("plan_window_needs_detail")
        window[new_detail_stage["stage_id"]] = next_detail
    elif next_detail:
        deny("plan_window_detail_unexpected")
    details = {**facts(db, project, policy, "low"), "stage": str(stage_id),
               "evidence": verified, "window": window}
    subject_hash = digest({"plan": revision.digest, "progress": progress.version,
                           "stage": str(stage_id), "evidence": verified, "window": window})
    record(db, project, revision, actor, "advance", "approve", progress.version, subject_hash, reason, details)
    progress.completed = {**progress.completed, str(stage_id): verified}
    progress.version += 1
    progress.current_stage_id = uuid.UUID(following[0]["stage_id"]) if following else None
    invalidate_open(db, project.id)
    db.flush()


def view(db, project, row, progress):
    if row is None:
        return None
    approval = decision(db, row, "activate")
    consultation = db.get(ManagementConsultation, row.consultation_id)
    parent = db.get(PlanRevision, row.parent_id) if row.parent_id else None
    previous = {s["stage_id"]: s for s in parent.content["stages"]} if parent else {}
    current = {s["stage_id"]: s for s in row.content["stages"]}
    active = bool(progress and progress.revision_id == row.id)
    status = "active" if active else "proposed"
    if approval and not active:
        status = "superseded" if approval.outcome == "approve" else approval.outcome
    elif not active and (row.parent_id != (progress.revision_id if progress else None)
                        or consultation.context_snapshot.get("base_progress_version", 0) != (progress.version if progress else 0)):
        status = "stale"
    return {"id": str(row.id), "number": row.number, "status": status, "digest": row.digest,
            "parent_id": str(row.parent_id) if row.parent_id else None, "content": row.content,
            "risk": risk(row, parent), "consultation_id": str(row.consultation_id),
            "author_id": str(consultation.lead_id), "opinion": consultation.opinion,
            "dispositions": consultation.final["payload"]["dispositions"],
            "changes": {"added": sorted(current.keys() - previous.keys()),
                        "removed": sorted(previous.keys() - current.keys()),
                        "changed": sorted(sid for sid in current.keys() & previous.keys() if previous[sid] != current[sid])},
            "decision": {"outcome": approval.outcome, "reason": approval.reason,
                         "actor_id": str(approval.actor_id)} if approval else None}
