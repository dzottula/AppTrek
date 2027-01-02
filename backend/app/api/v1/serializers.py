"""Small serializers shared by identity-related endpoints."""

import uuid
from datetime import timezone

from sqlalchemy import select

from app.models.work import Evidence, Submission
from app.services.gateway import limits_dict

ALTERNATIVE_EVIDENCE_KINDS = frozenset({"manual_check", "url", "document"})


def alternative_evidence(db, publication):
    """Latest passing non-executor evidence bound to the publication."""

    if db is None or publication is None or publication.submission_id is None:
        return None
    submission = db.get(Submission, publication.submission_id)
    if submission is None:
        return None
    executor = submission.executor_participant_id or submission.created_by
    evidence = db.execute(
        select(Evidence)
        .where(
            Evidence.submission_id == publication.submission_id,
            Evidence.status == "passed",
            Evidence.source_kind.in_(tuple(ALTERNATIVE_EVIDENCE_KINDS)),
            Evidence.created_by != executor,
        )
        .order_by(Evidence.created_at.desc(), Evidence.id.desc())
        .limit(1)
    ).scalar_one_or_none()
    return evidence_dict(evidence) if evidence is not None else None


def participant_dict(participant, colleague_id=None) -> dict:
    return {
        "id": str(participant.id),
        "handle": participant.handle,
        "kind": participant.kind,
        "display_name": participant.display_name,
        "archived": participant.archived_at is not None,
        # DOG-01: explicit 1:1 link to the colleague card (never guessed by
        # name or handle). ``None`` for a person or a not-yet-linked identity.
        "colleague_id": str(colleague_id) if colleague_id is not None else None,
        "created_at": participant.created_at.isoformat()
        if participant.created_at
        else None,
    }


def membership_dict(membership) -> dict:
    return {
        "participant_id": str(membership.participant_id),
        "scope_kind": membership.scope_kind,
        "scope_id": str(membership.scope_id) if membership.scope_id else None,
        "role": membership.role,
        "functions": membership.functions or [],
        "archived": membership.archived_at is not None,
        "created_at": membership.created_at.isoformat()
        if membership.created_at
        else None,
    }


def _iso(value) -> str | None:
    return value.isoformat() if value else None


def project_dict(project) -> dict:
    return {
        "id": str(project.id),
        "slug": project.slug,
        "lead_id": str(project.lead_id) if project.lead_id else None,
        "lead_version": project.lead_version,
        "name": project.name,
        "description": project.description,
        "owner_participant_id": str(project.owner_participant_id)
        if project.owner_participant_id
        else None,
        "status": project.status,
        "version": project.version,
        "archived": project.archived_at is not None,
        "created_at": _iso(project.created_at),
        "updated_at": _iso(project.updated_at),
    }


def task_dict(task) -> dict:
    return {
        "id": str(task.id),
        "project_id": str(task.project_id),
        "number": task.number,
        "complexity": task.complexity,
        "priority": task.priority,
        "team": task.team,
        "team_revision": task.team_revision,
        "direction_id": str(task.direction_id) if task.direction_id else None,
        "parent_task_id": str(task.parent_task_id) if task.parent_task_id else None,
        "acceptance_criteria": task.acceptance_criteria,
        "spec_state": task.spec_state,
        "working_spec_revision_id": str(task.working_spec_revision_id) if task.working_spec_revision_id else None,
        "approved_spec_revision_id": str(task.approved_spec_revision_id) if task.approved_spec_revision_id else None,
        "title": task.title,
        "description": task.description,
        "state": task.state,
        "risk": task.risk,
        "autonomy": task.autonomy,
        "effective_autonomy": getattr(
            task, "effective_autonomy", None
        )
        or task.autonomy,
        "formality": task.formality,
        "assignee_participant_id": str(task.assignee_participant_id)
        if task.assignee_participant_id
        else None,
        "version": task.version,
        "created_by": str(task.created_by),
        "created_at": _iso(task.created_at),
        "updated_at": _iso(task.updated_at),
        "done_at": _iso(task.done_at),
        "archived_at": _iso(task.archived_at),
        "archived": task.archived_at is not None,
    }


def spec_revision_dict(revision) -> dict:
    return {
        "id": str(revision.id),
        "task_id": str(revision.task_id),
        "number": revision.number,
        "body": revision.body,
        "criteria": revision.criteria,
        "source": "manager" if revision.management_origin else "manual",
        "created_by": str(revision.created_by),
        "created_at": _iso(revision.created_at),
    }


def submission_dict(submission) -> dict:
    return {
        "id": str(submission.id),
        "team_revision": submission.team_revision,
        "task_id": str(submission.task_id),
        "run_id": str(submission.run_id),
        "spec_revision_id": str(submission.spec_revision_id),
        "summary": submission.summary,
        "repository_snapshot": submission.repository_snapshot,
        "payload": submission.payload,
        "created_by": str(submission.created_by),
        "executor_participant_id": str(submission.executor_participant_id)
        if submission.executor_participant_id
        else None,
        "on_behalf_of": str(submission.on_behalf_of)
        if submission.on_behalf_of
        else None,
        "created_at": _iso(submission.created_at),
    }


def review_dict(review) -> dict:
    return {
        "id": str(review.id),
        "submission_id": str(review.submission_id),
        "reviewer_participant_id": str(review.reviewer_participant_id),
        "verdict": review.verdict,
        "comment": review.comment,
        "created_at": _iso(review.created_at),
    }


def review_resolution_dict(resolution) -> dict:
    return {
        "id": str(resolution.id),
        "review_id": str(resolution.review_id),
        "task_id": str(resolution.task_id),
        "resolved_by": str(resolution.resolved_by),
        "comment": resolution.comment,
        "created_at": _iso(resolution.created_at),
    }


def approval_dict(approval, *, utc: bool = False) -> dict:
    def timestamp(value):
        return _iso(value.astimezone(timezone.utc) if utc and value is not None else value)

    return {
        "id": str(approval.id),
        "task_id": str(approval.task_id),
        "kind": approval.kind,
        "approver_participant_id": str(approval.approver_participant_id),
        "decision": approval.decision,
        "comment": approval.comment,
        "subject_kind": approval.subject_kind,
        "subject_snapshot": approval.subject_snapshot,
        "created_at": timestamp(approval.created_at),
        "invalidated_at": timestamp(approval.invalidated_at),
        "invalidated_reason": approval.invalidated_reason,
        "expires_at": timestamp(approval.expires_at),
    }


def evidence_dict(evidence) -> dict:
    return {
        "id": str(evidence.id),
        "task_id": str(evidence.task_id),
        "submission_id": str(evidence.submission_id)
        if evidence.submission_id
        else None,
        "criterion": evidence.criterion,
        "status": evidence.status,
        "source_kind": evidence.source_kind,
        "source_ref": evidence.source_ref,
        "kind": evidence.kind,
        "uri_or_text": evidence.uri_or_text,
        "hash": evidence.hash,
        "verified_by_server": evidence.server_attested,
        "supersedes_id": str(evidence.supersedes_id)
        if evidence.supersedes_id
        else None,
        "created_by": str(evidence.created_by),
        "created_at": _iso(evidence.created_at),
    }


def task_event_dict(event) -> dict:
    return {
        "id": str(event.id),
        "task_id": str(event.task_id),
        "from_state": event.from_state,
        "to_state": event.to_state,
        "command": event.command,
        "actor_participant_id": str(event.actor_participant_id),
        "at": _iso(event.at),
        "reason": event.reason,
        "version_before": event.version_before,
        "version_after": event.version_after,
        "spec_revision_id": str(event.spec_revision_id) if event.spec_revision_id else None,
    }


def discussion_dict(discussion) -> dict:
    return {
        "id": str(discussion.id),
        "project_id": str(discussion.project_id),
        "task_id": str(discussion.task_id) if discussion.task_id else None,
        "title": discussion.title,
        "version": discussion.version,
        "created_by": str(discussion.created_by),
        "created_at": _iso(discussion.created_at),
        "archived_at": _iso(discussion.archived_at),
        "archived": discussion.archived_at is not None,
    }


def message_dict(message) -> dict:
    return {
        "id": str(message.id),
        "discussion_id": str(message.discussion_id),
        "number": message.number,
        "author_participant_id": str(message.author_participant_id),
        "body": message.body,
        "current_revision": message.current_revision_number,
        "meta": message.meta or {},
        "moderated_at": _iso(message.moderated_at),
        "moderated_by": str(message.moderated_by)
        if message.moderated_by
        else None,
        "moderation_reason": message.moderation_reason,
        "hidden": message.hidden_at is not None,
        "created_at": _iso(message.created_at),
    }


def message_revision_dict(revision) -> dict:
    return {
        "id": str(revision.id),
        "message_id": str(revision.message_id),
        "number": revision.number,
        "body": revision.body,
        "edited_by": str(revision.edited_by),
        "created_at": _iso(revision.created_at),
    }


def proposal_dict(proposal, *, db=None, viewer_id=None) -> dict:
    data = {
        "id": str(proposal.id),
        "discussion_id": str(proposal.discussion_id),
        "message_id": str(proposal.message_id) if proposal.message_id else None,
        "title": proposal.title,
        "body": proposal.body,
        **({"document_change": proposal.document_change} if proposal.document_change else {}),
        "status": proposal.status,
        "created_by": str(proposal.created_by),
        "created_at": _iso(proposal.created_at),
        "decided_at": _iso(proposal.decided_at),
    }
    change = proposal.document_change or {}
    if change.get("v") == 2:
        knowledge = {
            "v": 2,
            "action": change.get("action"),
            "target": change.get("target"),
            "title": change.get("title"),
            "metadata": change.get("metadata"),
            "links": change.get("links"),
            "rationale": change.get("rationale"),
            "digest": change.get("digest"),
            "appliable": change.get("appliable", True),
        }
        sources = change.get("sources") or []
        if db is not None:
            from app.services import knowledge_sources

            knowledge["sources"] = knowledge_sources.resolve_for_view(
                db,
                project_id=uuid.UUID(str(change.get("project"))),
                viewer_id=viewer_id,
                refs=sources,
            )
        else:
            knowledge["sources"] = sources
        data["knowledge"] = knowledge
    return data


def decision_dict(decision) -> dict:
    return {
        "id": str(decision.id),
        "proposal_id": str(decision.proposal_id),
        "decision": decision.decision,
        "rationale": decision.rationale,
        "decided_by": str(decision.decided_by),
        "created_at": _iso(decision.created_at),
    }


def vote_dict(vote, participant) -> dict:
    return {
        "id": str(vote.id),
        "task_id": str(vote.task_id),
        "participant_id": str(vote.participant_id),
        "participant_handle": participant.handle,
        "weight": vote.weight,
        "created_at": _iso(vote.created_at),
    }


def job_dict(job) -> dict:
    return {
        "id": str(job.id),
        "kind": job.kind,
        "payload": dict(job.payload or {}),
        "status": job.status,
        "run_at": _iso(job.run_at),
        "attempts": job.attempts,
        "max_attempts": job.max_attempts,
        "lease_owner": job.lease_owner,
        "lease_expires_at": _iso(job.lease_expires_at),
        "lease_epoch": job.lease_epoch,
        "last_error": job.last_error,
        "created_at": _iso(job.created_at),
        "updated_at": _iso(job.updated_at),
    }


# --- Model Gateway (ТЗ-03 stage 1) --------------------------------------
def masked_api_key(provider, settings) -> str | None:
    """Return a non-reversible hint; the plaintext key never leaves the API."""

    from app.security.crypto import SecretCipherError, decrypt_secret_any

    if not provider.api_key_encrypted:
        return None
    if not settings.app_secret_key:
        return "***"
    try:
        plaintext = decrypt_secret_any(settings, provider.api_key_encrypted)
    except SecretCipherError:
        return "***"
    if len(plaintext) < 8:
        return "***"
    return f"***{plaintext[-4:]}"


AUTH_METHODS = {
    "openai_compatible": ("none", "api_key"),
    "openai_responses": ("api_key", "account"),
    "anthropic_messages": ("api_key",),
    "chatgpt_plan": ("account", "api_key"),
}


def model_provider_dict(provider, settings, models: tuple[int, int]) -> dict:
    """The provider record with the authorization methods its kind supports
    (``models`` = total and enabled model counts)."""
    return {
        "id": str(provider.id),
        "name": provider.name,
        "kind": provider.kind,
        "base_url": provider.base_url,
        "auth_method": provider.auth_method,
        "auth_methods": list(AUTH_METHODS.get(provider.kind, ())),
        "has_api_key": provider.api_key_encrypted is not None,
        "masked_api_key": masked_api_key(provider, settings),
        "timeout_seconds": provider.timeout_seconds,
        "max_output_tokens": provider.max_output_tokens,
        "is_enabled": provider.is_enabled,
        "allow_unknown_cost": provider.allow_unknown_cost,
        "unknown_cost_reserve": str(provider.unknown_cost_reserve),
        "models_total": models[0],
        "models_enabled": models[1],
        "created_at": _iso(provider.created_at),
        "updated_at": _iso(provider.updated_at),
    }


def _amount(value) -> str | None:
    return str(value) if value is not None else None


def model_config_dict(
    config, settings=None, provider=None, revision=None
) -> dict:
    """The model record; with ``settings`` and ``provider`` it also carries the
    declared context, the model's answer limit and the computed ``limits``."""
    payload = {
        "id": str(config.id),
        "provider_id": str(config.provider_id),
        "model_id": config.model_id,
        "display_name": config.display_name,
        "capabilities": dict(config.capabilities or {}),
        "context_window": config.context_window,
        "is_default": config.is_default,
        "is_enabled": config.is_enabled,
        "cost_input_per_1k": _amount(config.cost_input_per_1k),
        "cost_output_per_1k": _amount(config.cost_output_per_1k),
        "currency": config.currency,
        "created_at": _iso(config.created_at),
    }
    if settings is not None and provider is not None:
        payload["runtime_context"] = config.runtime_context
        payload["reported_output"] = config.reported_output
        payload["catalog_present"] = config.catalog_present
        payload["manual_context"] = config.manual_context
        payload["context_window_declared"] = config.context_window_declared
        payload["max_output_tokens"] = config.max_output_tokens
        payload["limits"] = limits_dict(config, provider, revision, settings)
    return payload


def colleague_dict(colleague, revision=None) -> dict:
    payload = {
        "id": str(colleague.id),
        "name": colleague.name,
        "handle": colleague.handle,
        "portrait_path": colleague.portrait_path,
        "is_system_secretary": colleague.is_system_secretary,
        "seat_version": colleague.seat_version,
        "status": colleague.status,
        "archived": colleague.status == "archived",
        "kind": colleague.kind,
        # Informational only (DOG-01): declared external model/harness, not a
        # confirmed execution model and not an AppTrek provider binding.
        "external_model": getattr(colleague, "external_model", None),
        "external_harness": getattr(colleague, "external_harness", None),
        # The AI participant identity; ``null`` until lazily created.
        "participant_id": str(colleague.participant_id)
        if colleague.participant_id
        else None,
        "created_at": _iso(colleague.created_at),
        "revision": colleague_revision_dict(revision) if revision else None,
    }
    return payload


def colleague_revision_dict(revision) -> dict:
    return {
        "id": str(revision.id),
        "colleague_id": str(revision.colleague_id),
        "revision_number": revision.revision_number,
        "persona_text": revision.persona_text,
        "model_config_id": str(revision.model_config_id)
        if revision.model_config_id
        else None,
        "temperature": str(revision.temperature),
        "max_tokens": revision.max_tokens,
        "created_by": str(revision.created_by),
        "created_at": _iso(revision.created_at),
    }


def model_run_dict(run) -> dict:
    return {
        "id": str(run.id),
        "colleague_id": str(run.colleague_id) if run.colleague_id else None,
        "project_id": str(run.project_id) if run.project_id else None,
        "purpose": run.purpose,
        "provider_id": str(run.provider_id),
        "requested_model_id": run.requested_model_id,
        "actual_model_id": run.actual_model_id,
        "config_revision_id": str(run.config_revision_id)
        if run.config_revision_id
        else None,
        "prompt_tokens": run.prompt_tokens,
        "completion_tokens": run.completion_tokens,
        "cost_amount": str(run.cost_amount) if run.cost_amount is not None else None,
        "currency": run.currency,
        "latency_ms": run.latency_ms,
        "status": run.status,
        "error_code": run.error_code,
        "request_fingerprint": run.request_fingerprint,
        "cost_unknown": run.cost_unknown,
        "budget_period": run.budget_period,
        "created_at": _iso(run.created_at),
    }


def model_budget_dict(budget) -> dict:
    return {
        "id": str(budget.id),
        "scope": budget.scope,
        "scope_id": str(budget.scope_id) if budget.scope_id else None,
        "period": budget.period,
        "limit_amount": str(budget.limit_amount),
        "spent_amount": str(budget.spent_amount),
        "currency": budget.currency,
        "updated_at": _iso(budget.updated_at),
    }


# --- Documents & colleague runtime (ТЗ-03 stage 2) ---------------------
def document_revision_dict(revision) -> dict:
    return {
        "id": str(revision.id),
        "document_id": str(revision.document_id),
        "revision_number": revision.revision_number,
        "sha256": revision.sha256,
        "source": revision.source,
        "created_by": str(revision.created_by),
        "created_at": _iso(revision.created_at),
    }


def document_revision_detail_dict(revision) -> dict:
    """Revision summary plus the full content, for a specific version view."""

    data = document_revision_dict(revision)
    data["content"] = revision.content
    return data


def document_link_dict(link) -> dict:
    return {
        "to_document_id": str(link.to_document_id),
        "created_at": _iso(link.created_at),
    }


def document_dict(document, latest=None, links=None) -> dict:
    return {
        "id": str(document.id),
        "project_id": str(document.project_id),
        "key": document.key,
        "title": document.title,
        "source_kind": document.source_kind,
        "kind": document.kind,
        "dependency_keys": list(document.dependency_keys or []),
        "import_batch": document.import_batch,
        "path": document.path,
        # KNOW-01 catalog fields.
        "category": document.category,
        "status": document.status,
        "summary": document.summary,
        "tags": list(document.tags or []),
        # State version for optimistic concurrency control (KNOW-01.2).
        "row_version": document.row_version,
        "sha256": latest.sha256 if latest else None,
        "created_by": str(document.created_by),
        "created_at": _iso(document.created_at),
        "updated_at": _iso(document.updated_at),
        "latest": document_revision_dict(latest) if latest else None,
        "content": latest.content if latest else None,
        "links": [document_link_dict(link) for link in links]
        if links is not None
        else None,
    }


def context_manifest_dict(manifest) -> dict:
    return {
        "id": str(manifest.id),
        "run_id": str(manifest.run_id),
        "project_id": str(manifest.project_id),
        "colleague_revision_id": str(manifest.colleague_revision_id)
        if manifest.colleague_revision_id
        else None,
        "model_config_id": str(manifest.model_config_id)
        if manifest.model_config_id
        else None,
        "provider_id": str(manifest.provider_id) if manifest.provider_id else None,
        "purpose": manifest.purpose,
        "step": manifest.step,
        "items": list(manifest.items or []),
        "dropped_items": list(manifest.dropped_items or []),
        "breakdown": dict(manifest.breakdown or {}),
        "tool_outputs": list(manifest.tool_outputs or []),
        "token_estimate": manifest.token_estimate,
        "token_limit": manifest.token_limit,
        "truncated": manifest.truncated,
        "created_at": _iso(manifest.created_at),
    }


def colleague_tool_call_dict(call) -> dict:
    return {
        "id": str(call.id),
        "run_id": str(call.run_id),
        "step": call.step,
        "tool_name": call.tool_name,
        "arguments": dict(call.arguments or {}),
        "allowed": call.allowed,
        "result": call.result,
        "reason_code": call.reason_code,
        "created_at": _iso(call.created_at),
    }


def colleague_run_dict(run) -> dict:
    return {
        "id": str(run.id),
        "colleague_id": str(run.colleague_id) if run.colleague_id else None,
        "project_id": str(run.project_id),
        "discussion_id": str(run.discussion_id),
        "trigger_message_id": str(run.trigger_message_id)
        if run.trigger_message_id
        else None,
        "response_message_id": str(run.response_message_id)
        if run.response_message_id
        else None,
        "status": run.status,
        "error_code": run.error_code,
        "steps": run.steps,
        "revision_id": str(run.revision_id) if run.revision_id else None,
        "model_config_id": str(run.model_config_id)
        if run.model_config_id
        else None,
        "provider_id": str(run.provider_id) if run.provider_id else None,
        "requested_model_id": run.requested_model_id,
        "params": dict(run.params or {}),
        "config_hash": run.config_hash,
        "snapshot_at": _iso(run.snapshot_at),
        "created_at": _iso(run.created_at),
        "updated_at": _iso(run.updated_at),
    }


def task_proposal_dict(proposal) -> dict:
    return {
        "id": str(proposal.id),
        "project_id": str(proposal.project_id),
        "colleague_id": str(proposal.colleague_id)
        if proposal.colleague_id
        else None,
        "run_id": str(proposal.run_id) if proposal.run_id else None,
        "discussion_id": str(proposal.discussion_id)
        if proposal.discussion_id
        else None,
        "title": proposal.title,
        "description": proposal.description,
        "risk": proposal.risk,
        "autonomy": proposal.autonomy,
        "formality": proposal.formality,
        "source_refs": list(proposal.source_refs or []),
        "status": proposal.status,
        "created_task_id": str(proposal.created_task_id)
        if proposal.created_task_id
        else None,
        "decided_by": str(proposal.decided_by) if proposal.decided_by else None,
        "decided_at": _iso(proposal.decided_at),
        "created_at": _iso(proposal.created_at),
    }


def _masked_token(token_encrypted) -> str | None:
    # The ciphertext is never exposed; the UI only needs to know one is set.
    return "***" if token_encrypted else None


def repository_dict(binding) -> dict | None:
    if binding is None:
        return None
    return {
        "id": str(binding.id),
        "project_id": str(binding.project_id),
        "provider": binding.provider,
        "owner": binding.owner,
        "name": binding.name,
        "base_branch": binding.base_branch,
        "api_base_url": binding.api_base_url,
        "is_enabled": binding.is_enabled,
        "token": _masked_token(binding.token_encrypted),
        "created_by": str(binding.created_by)
        if binding.created_by
        else None,
        "created_at": _iso(binding.created_at),
        "updated_at": _iso(binding.updated_at),
    }


def publication_dict(publication, db=None) -> dict | None:
    if publication is None:
        return None
    return {
        "id": str(publication.id),
        "project_id": str(publication.project_id),
        "task_id": str(publication.task_id),
        "submission_id": str(publication.submission_id)
        if publication.submission_id
        else None,
        "branch": publication.branch,
        "head_sha": publication.head_sha,
        "reviewed_head_sha": publication.reviewed_head_sha,
        "repo_full_name": publication.repo_full_name,
        "base_branch": publication.base_branch,
        "base_branch_snapshot": publication.base_branch_snapshot,
        "merged_sha": publication.merged_sha,
        "base_sha_at_create": publication.base_sha_at_create,
        "base_sha_at_confirm": publication.base_sha_at_confirm,
        "ancestry_proof": publication.ancestry_proof,
        "deadline_at": _iso(publication.deadline_at),
        "reason": publication.reason,
        "confirmed_at": _iso(publication.confirmed_at),
        "confirmed_by": str(publication.confirmed_by)
        if publication.confirmed_by
        else None,
        "method": publication.method,
        "checks_state": publication.checks_state,
        "checks_alternative_evidence": alternative_evidence(db, publication),
        "state": publication.state,
        "reconcile_attempts": publication.reconcile_attempts,
        "reconcile_error": publication.reconcile_error,
        "last_reconcile_at": _iso(publication.last_reconcile_at),
    }
