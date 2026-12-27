"""Model Gateway API (ТЗ-03 stage 1).

Providers, model configs, colleagues with append-only revisions, manual
completion runs, run journal and budgets. Mutating provider/config/budget and
colleague data is restricted to instance administrators. Every mutation is
audited; provider keys are never returned in plaintext.
"""

from __future__ import annotations

from typing import Literal
from pydantic import BaseModel
import time
import uuid

import httpx
from decimal import Decimal
from datetime import timedelta
from app.models.diagnostics import PlanLogin

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from sqlalchemy import and_, func, or_, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.deps import (
    Principal,
    client_ip,
    enforce_scope,
    get_db,
    get_principal,
    get_settings,
    require_csrf,
)
from app.api.v1.schemas import (
    PlanSetup, RoleChange, IdentityChange,
    BudgetUpsertRequest,
    ColleagueCreateRequest,
    ColleaguePatchRequest,
    ColleagueRevisionCreateRequest,
    CompleteRequest,
    ModelConfigCheckRequest,
    ModelConfigCreateRequest,
    ModelConfigPatchRequest,
    ModelProviderCreateRequest,
    ModelProviderPatchRequest,
    ModelProviderTestRequest,
    ModelProviderDraftTestRequest,
)
from app.api.v1.serializers import (
    colleague_dict,
    colleague_revision_dict,
    model_budget_dict,
    model_config_dict,
    model_provider_dict,
    model_run_dict,
)
from app.config import Settings
from app.core.errors import DomainError
from app.core.logging import request_id_var
from app.models.gateway import (
    Colleague,
    ColleagueRevision,
    ModelBudget,
    ModelConfig,
    ModelProvider,
    ModelRun,
)
from app.models.membership import Membership
from app.models.work import Assignment, Review, Submission
from app.policy.engine import ADMIN_ROLES, READ_ROLES, WRITE_ROLES
from app.security.crypto import encrypt_secret
from app.services import gateway, plan_chat, chat_oauth, colleague_runtime, colleague_lifecycle
from app.services.auth import utcnow
from app.services import project_lead as lead
from app.models.participant import Participant
from app.models.gateway import ChatPlan
from app.services.audit import record_audit
from app.services.membership import active_membership, is_instance_admin

router = APIRouter()


# --- Helpers ---------------------------------------------------------------


def _require_admin(db: Session, principal: Principal) -> None:
    if not is_instance_admin(db, principal.participant_id):
        raise HTTPException(
            status_code=403, detail="instance administrator role required"
        )


def _audit(
    db: Session,
    request: Request,
    *,
    action: str,
    result: str,
    actor: uuid.UUID | None,
    project_id: uuid.UUID | None = None,
    target_type: str = "model_gateway",
    target_id: str | None = None,
    details: dict | None = None,
    reason: str | None = None,
) -> None:
    record_audit(
        db,
        action=action,
        result=result,
        actor_participant_id=actor,
        project_id=project_id,
        target_type=target_type,
        target_id=target_id,
        request_id=request_id_var.get(),
        ip=client_ip(request),
        details=details,
        reason=reason,
    )


def _commit(db: Session) -> None:
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise DomainError(
            status_code=409,
            reason_code="conflict",
            message="the request conflicts with existing data",
        ) from exc


def _provider_or_404(db: Session, provider_id: uuid.UUID) -> ModelProvider:
    provider = db.get(ModelProvider, provider_id)
    if provider is None:
        raise HTTPException(status_code=404, detail="model provider not found")
    return provider


def _config_or_404(db: Session, config_id: uuid.UUID) -> ModelConfig:
    config = db.get(ModelConfig, config_id)
    if config is None:
        raise HTTPException(status_code=404, detail="model config not found")
    return config


def _colleague_or_404(db: Session, colleague_id: uuid.UUID) -> Colleague:
    colleague = db.get(Colleague, colleague_id)
    if colleague is None:
        raise HTTPException(status_code=404, detail="colleague not found")
    return colleague


def _require_enabled_config(
    db: Session, config_id: uuid.UUID
) -> ModelConfig:
    config = _config_or_404(db, config_id)
    provider = _provider_or_404(db, config.provider_id)
    if provider.kind == plan_chat.KIND:
        plan = db.get(ChatPlan, provider.id)
        if not plan or not plan.shared_consent or not plan.credentials or not plan.consent_at:
            chat_oauth.deny("chatgpt_access", 403)
    if not config.is_enabled:
        raise DomainError(
            status_code=422,
            reason_code="invalid_model_config",
            message="model config is disabled",
        )
    # Модель активна только вместе со своим провайдером (как в UI): выбрать
    # выключенного провайдера для ИИ-коллеги нельзя.
    if not provider.is_enabled:
        raise DomainError(
            status_code=422,
            reason_code="invalid_model_config",
            message="model provider is disabled",
        )
    return config


def _reject_second_system_secretary(db: Session) -> None:
    """Даша is the single system secretary (ADR-050).

    A disabled secretary keeps the seat: the rule ignores ``status`` so an
    existing colleague cannot be silently replaced by creating a new one. The
    partial unique index (migration 0018) is the safety net for concurrent
    requests.
    """

    existing = db.execute(
        select(Colleague.id).where(Colleague.role == "system_secretary")
        .limit(1)
    ).scalar_one_or_none()
    if existing is not None:
        raise DomainError(
            status_code=409,
            reason_code="system_secretary_exists",
            message="the system secretary colleague already exists",
        )


def _invalid_colleague_config(message: str) -> DomainError:
    return DomainError(
        status_code=422,
        reason_code="invalid_colleague_config",
        message=message,
    )


def _validate_messages(messages: list[dict]) -> None:
    if not messages:
        raise DomainError(
            status_code=422,
            reason_code="invalid_messages",
            message="at least one message is required",
        )
    for message in messages:
        if not isinstance(message, dict):
            raise DomainError(
                status_code=422,
                reason_code="invalid_messages",
                message="each message must be an object",
            )
        role = message.get("role")
        content = message.get("content")
        if role not in ("system", "user", "assistant"):
            raise DomainError(
                status_code=422,
                reason_code="invalid_messages",
                message="message role must be system, user or assistant",
            )
        if not isinstance(content, str):
            raise DomainError(
                status_code=422,
                reason_code="invalid_messages",
                message="message content must be a string",
            )


def _project_membership(
    db: Session, principal: Principal, project_id: uuid.UUID
) -> Membership | None:
    return active_membership(
        db,
        participant_id=principal.participant_id,
        scope_kind="project",
        scope_id=project_id,
    )


def _is_project_member(
    db: Session, principal: Principal, project_id: uuid.UUID
) -> bool:
    return _project_membership(db, principal, project_id) is not None


def _require_project_role(
    db: Session,
    request: Request,
    principal: Principal,
    project_id: uuid.UUID,
    *,
    roles: frozenset[str],
) -> Membership:
    membership = _project_membership(db, principal, project_id)
    if membership is not None and membership.role in roles:
        return membership
    _audit(
        db,
        request,
        action="model.project_access",
        result="deny",
        actor=principal.participant_id,
        target_type="project",
        target_id=str(project_id),
        details={"reason_code": "access_denied"},
    )
    db.commit()
    if membership is None:
        raise HTTPException(status_code=404, detail="project not found")
    raise HTTPException(
        status_code=403, detail="project role does not permit this action"
    )


def _test_limiter(request: Request, settings: Settings):
    limiter = getattr(request.app.state, "gateway_test_limiter", None)
    if limiter is None:
        limiter = gateway.SlidingWindowLimiter(
            settings.gateway_test_rate_limit_max,
            settings.gateway_test_rate_limit_window_seconds,
        )
        request.app.state.gateway_test_limiter = limiter
    return limiter


# --- Providers -------------------------------------------------------------


def _model_counts(db: Session, provider_ids) -> dict[uuid.UUID, tuple[int, int]]:
    """``(total, enabled)`` model counts per provider, read in one grouped query."""
    ids = list(provider_ids)
    if not ids:
        return {}
    rows = db.execute(
        select(
            ModelConfig.provider_id,
            func.count(),
            func.count().filter(ModelConfig.is_enabled.is_(True)),
        )
        .where(ModelConfig.provider_id.in_(ids))
        .group_by(ModelConfig.provider_id)
    ).all()
    return {provider_id: (total, enabled) for provider_id, total, enabled in rows}


@router.get("/model-providers")
def list_model_providers(
    request: Request,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "models:read")
    _require_admin(db, principal)
    settings: Settings = get_settings(request)
    rows = list(
        db.execute(select(ModelProvider).order_by(ModelProvider.created_at)).scalars()
    )
    counts = _model_counts(db, [provider.id for provider in rows])
    providers = []
    for provider in rows:
        item = model_provider_dict(provider, settings, counts.get(provider.id, (0, 0)))
        if provider.kind == plan_chat.KIND:
            plan = db.get(ChatPlan, provider.id)
            if not plan or plan.owner_id != principal.participant_id:
                continue
            item["account_connected"] = bool(plan.credentials and plan.consent_at)
            item["shared_consent"] = plan.shared_consent
            item["project_id"] = str(plan.project_id) if plan.project_id else None
        providers.append(item)
    return {"providers": providers}


@router.post("/model-providers", status_code=201)
def create_model_provider(
    body: ModelProviderCreateRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "models:write")
    _require_admin(db, principal)
    settings: Settings = get_settings(request)
    egress = gateway.resolve_egress(body.base_url, settings)
    base_url = egress.base_url

    encrypted: str | None = None
    if body.kind != "openai_compatible" and not body.api_key:
        chat_oauth.deny("api_key_required", 422)
    if body.api_key:
        if not settings.app_secret_key:
            raise DomainError(
                status_code=500,
                reason_code="secret_key_missing",
                message="APP_SECRET_KEY is required to store provider keys",
            )
        encrypted = encrypt_secret(settings.app_secret_key, body.api_key)

    provider = ModelProvider(
        id=uuid.uuid4(),
        name=body.name,
        kind=body.kind,
        base_url=base_url,
        api_key_encrypted=encrypted,
        timeout_seconds=body.timeout_seconds,
        max_output_tokens=body.max_output_tokens,
        allow_unknown_cost=body.allow_unknown_cost,
        unknown_cost_reserve=Decimal(str(body.unknown_cost_reserve)),
        created_by=principal.participant_id,
    )
    db.add(provider)
    _audit(
        db,
        request,
        action="model.provider.create",
        result="allow",
        actor=principal.participant_id,
        target_type="model_provider",
        target_id=str(provider.id),
        details={"egress_address": egress.address},
    )
    _commit(db)
    return {"provider": model_provider_dict(provider, settings, (0, 0))}


# A plan provider (chatgpt_plan) carries no credentials of its own: the account
# binding holds them. Only the display name, timeout and pause switch may change
# here; every technical field stays closed (``chatgpt_access``).
PLAN_PROVIDER_FIELDS = frozenset({"name", "is_enabled", "timeout_seconds"})
PLAN_CONFIG_FIELDS = frozenset(
    {"is_enabled", "context_window", "context_window_declared", "max_output_tokens"}
)


@router.patch("/model-providers/{provider_id}")
def patch_model_provider(
    provider_id: uuid.UUID,
    body: ModelProviderPatchRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "models:write")
    _require_admin(db, principal)
    settings: Settings = get_settings(request)
    provider = _provider_or_404(db, provider_id)
    old_route = (provider.kind, provider.base_url)
    if body.switch_to_key:
        if (provider.kind != plan_chat.KIND or body.kind != "openai_responses"
                or not body.api_key or not body.api_key.strip() or not body.base_url
                or principal.auth_kind != "session"
                or not body.model_fields_set <= PLAN_PROVIDER_FIELDS | {"switch_to_key", "kind", "api_key", "base_url"}):
            chat_oauth.deny("api_key_required", 422)
        plan = _plan_owner(db, principal, provider)
        for key in (uuid.uuid5(plan.owner_id, "provider-login/" + str(provider.id)), plan.project_id):
            pending = db.get(PlanLogin, key, with_for_update=True) if key else None
            if pending:
                pending.credentials = pending.pending = pending.session_id = pending.expires = None
        db.delete(plan)
        provider.kind = body.kind
        provider.allow_unknown_cost = False
        provider.unknown_cost_reserve = 0
    if provider.kind == plan_chat.KIND:
        plan = _plan_owner(db, principal, provider)
        if "max_output_tokens" in body.model_fields_set and body.max_output_tokens is None:
            provider.max_output_tokens = None
        allowed = PLAN_PROVIDER_FIELDS | ({"max_output_tokens"} if body.max_output_tokens is None else set())
        if not body.model_fields_set <= allowed:
            chat_oauth.deny("chatgpt_access", 403)
        if body.timeout_seconds is not None:
            provider.timeout_seconds = body.timeout_seconds
        if body.name is not None:
            provider.name = body.name
        if body.is_enabled is not None:
            provider.is_enabled = body.is_enabled
        _audit(
            db,
            request,
            action="model.provider.update",
            result="allow",
            actor=principal.participant_id,
            target_type="model_provider",
            target_id=str(provider.id),
        )
        _commit(db)
        counts = _model_counts(db, [provider.id]).get(provider.id, (0, 0))
        item = model_provider_dict(provider, settings, counts)
        item["account_connected"] = bool(plan.credentials and plan.consent_at)
        item["shared_consent"] = plan.shared_consent
        item["project_id"] = str(plan.project_id) if plan.project_id else None
        return {"provider": item}
    _ordinary(provider)

    if (provider.api_key_encrypted and body.kind and body.kind != provider.kind
            and "api_key" not in body.model_fields_set):
        chat_oauth.deny("reenter_api_key", 422)
    egress: gateway.EgressTarget | None = None
    if body.name is not None:
        provider.name = body.name
    if body.base_url is not None:
        egress = gateway.resolve_egress(body.base_url, settings)
        if provider.api_key_encrypted and provider.base_url != egress.base_url and "api_key" not in body.model_fields_set:
            chat_oauth.deny("reenter_api_key", 422)
        provider.base_url = egress.base_url
    if body.kind is not None:
        provider.kind = body.kind
    if "api_key" in body.model_fields_set:
        if body.api_key is None or body.api_key == "":
            provider.api_key_encrypted = None
        else:
            if not settings.app_secret_key:
                raise DomainError(
                    status_code=500,
                    reason_code="secret_key_missing",
                    message="APP_SECRET_KEY is required to store provider keys",
                )
            provider.api_key_encrypted = encrypt_secret(
                settings.app_secret_key, body.api_key
            )
    if provider.kind != "openai_compatible" and not provider.api_key_encrypted:
        chat_oauth.deny("api_key_required", 422)
    if old_route != (provider.kind, provider.base_url):
        for config in db.scalars(select(ModelConfig).where(ModelConfig.provider_id == provider.id)):
            config.reported_output = config.runtime_context = None
            if not config.manual_context:
                config.context_window_declared = None
    if body.timeout_seconds is not None:
        provider.timeout_seconds = body.timeout_seconds
    if "max_output_tokens" in body.model_fields_set:
        provider.max_output_tokens = body.max_output_tokens
    if body.is_enabled is not None:
        provider.is_enabled = body.is_enabled
    if body.allow_unknown_cost is not None:
        provider.allow_unknown_cost = body.allow_unknown_cost
    if body.unknown_cost_reserve is not None:
        provider.unknown_cost_reserve = Decimal(str(body.unknown_cost_reserve))

    _audit(
        db,
        request,
        action="model.provider.update",
        result="allow",
        actor=principal.participant_id,
        target_type="model_provider",
        target_id=str(provider.id),
        details={"egress_address": egress.address} if egress else None,
    )
    _commit(db)
    counts = _model_counts(db, [provider.id]).get(provider.id, (0, 0))
    return {"provider": model_provider_dict(provider, settings, counts)}


@router.delete("/model-providers/{provider_id}")
def delete_model_provider(
    provider_id: uuid.UUID,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "models:write")
    _require_admin(db, principal)
    provider = _provider_or_404(db, provider_id)
    _ordinary(provider)

    config_count = db.execute(
        select(func.count()).select_from(ModelConfig).where(
            ModelConfig.provider_id == provider.id
        )
    ).scalar_one()
    run_count = db.execute(
        select(func.count()).select_from(ModelRun).where(
            ModelRun.provider_id == provider.id
        )
    ).scalar_one()
    if config_count or run_count:
        raise DomainError(
            status_code=409,
            reason_code="provider_in_use",
            message="disable the provider instead of deleting it",
        )

    _audit(
        db,
        request,
        action="model.provider.delete",
        result="allow",
        actor=principal.participant_id,
        target_type="model_provider",
        target_id=str(provider.id),
    )
    db.delete(provider)
    _commit(db)
    return {"status": "ok"}


def _require_testable(provider: ModelProvider) -> None:
    _ordinary(provider)
    _require_enabled_provider(provider)


def _require_enabled_provider(provider: ModelProvider) -> None:
    """A paused provider sends nothing, diagnostics included (§5)."""
    if not provider.is_enabled:
        raise DomainError(
            status_code=409,
            reason_code="provider_disabled",
            message="provider is disabled",
        )


@router.post("/model-providers/{provider_id}/test")
def test_model_provider(
    provider_id: uuid.UUID,
    request: Request,
    body: ModelProviderTestRequest = ModelProviderTestRequest(),
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    """Check the saved provider's connection and authorization; nothing is generated."""
    enforce_scope(principal, "models:write")
    _require_admin(db, principal)
    settings: Settings = get_settings(request)
    provider = _provider_or_404(db, provider_id)
    plan = _plan_owner(db, principal, provider) if provider.kind == plan_chat.KIND else None
    _require_enabled_provider(provider)

    request.state.diagnostic = ("models", "provider_test", principal.participant_id, None)
    request.state.provider = request.path_params.get("provider_id") or getattr(body, "provider_id", None)
    limiter = _test_limiter(request, settings)
    if not limiter.allow(f"{principal.participant_id}:{provider.id}"):
        raise DomainError(
            status_code=429,
            reason_code="rate_limited",
            message="too many connection tests; retry later",
        )

    egress = gateway.resolve_egress(provider.base_url, settings)
    if plan:
        result = gateway.refresh_plan_models(db, settings=settings, provider=provider,
                                             plan=plan, save=False)
        result.update(method="models_list", checked_at=utcnow().isoformat())
    else:
        result = gateway.test_connection(
            db,
            settings=settings,
            provider=provider,
            transport=getattr(request.app.state, "gateway_transport", None),
        )
    request.state.failure = result["error_code"]
    _audit(
        db,
        request,
        action="model.provider.test",
        result="allow" if result["ok"] else "deny",
        actor=principal.participant_id,
        target_type="model_provider",
        target_id=str(provider.id),
        details={
            "ok": result["ok"],
            "method": result["method"],
            "error_code": result["error_code"],
            "error_detail": result.get("error_detail"),
            "egress_address": egress.address,
        },
    )
    _commit(db)
    return result


@router.post("/model-providers/{provider_id}/refresh-models")
def refresh_model_provider_models(
    provider_id: uuid.UUID,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    """Discover the provider catalog and add new models to it disabled."""
    enforce_scope(principal, "models:write")
    _require_admin(db, principal)
    settings: Settings = get_settings(request)
    provider = _provider_or_404(db, provider_id)
    plan = None
    if provider.kind == plan_chat.KIND:
        plan = _plan_owner(db, principal, provider)
        _require_enabled_provider(provider)
    else:
        _require_testable(provider)
    limiter = _test_limiter(request, settings)
    if not limiter.allow(f"{principal.participant_id}:{provider.id}"):
        raise DomainError(
            status_code=429,
            reason_code="rate_limited",
            message="too many connection tests; retry later",
        )

    egress = gateway.resolve_egress(provider.base_url, settings)
    if plan is not None:
        result = gateway.refresh_plan_models(
            db, settings=settings, provider=provider, plan=plan
        )
    else:
        result = gateway.refresh_provider_models(
            db,
            settings=settings,
            provider=provider,
            transport=getattr(request.app.state, "gateway_transport", None),
        )
    _audit(
        db,
        request,
        action="model.provider.refresh_models",
        result="allow" if result["ok"] else "deny",
        actor=principal.participant_id,
        target_type="model_provider",
        target_id=str(provider.id),
        details={
            "ok": result["ok"],
            "error_code": result["error_code"],
            "error_detail": result.get("error_detail"),
            "models_discovered": result.get("models_discovered"),
            "created": result.get("created"),
            "egress_address": egress.address,
        },
    )
    _commit(db)
    return result


@router.post("/model-providers/test")
def test_model_provider_draft(
    body: ModelProviderDraftTestRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    """Test a connection from unsaved form values (nothing is persisted)."""
    enforce_scope(principal, "models:write")
    _require_admin(db, principal)
    settings: Settings = get_settings(request)

    stored: ModelProvider | None = None
    if body.provider_id is not None:
        stored = _provider_or_404(db, body.provider_id)
        _require_testable(stored)

    request.state.diagnostic = ("models", "provider_test", principal.participant_id, None)
    request.state.provider = request.path_params.get("provider_id") or getattr(body, "provider_id", None)
    limiter = _test_limiter(request, settings)
    if not limiter.allow(
        f"{principal.participant_id}:draft:{body.provider_id or '-'}"
    ):
        raise DomainError(
            status_code=429,
            reason_code="rate_limited",
            message="too many connection tests; retry later",
        )

    egress = gateway.resolve_egress(body.base_url, settings)

    encrypted: str | None = None
    if "api_key" in body.model_fields_set:
        if body.api_key:
            if not settings.app_secret_key:
                raise DomainError(
                    status_code=500,
                    reason_code="secret_key_missing",
                    message="APP_SECRET_KEY is required to store provider keys",
                )
            encrypted = encrypt_secret(settings.app_secret_key, body.api_key)
    elif stored is not None:
        if stored.api_key_encrypted and (stored.base_url != egress.base_url or (body.kind and body.kind != stored.kind)):
            chat_oauth.deny("reenter_api_key", 422)
        encrypted = stored.api_key_encrypted
    kind = body.kind or (stored.kind if stored else "openai_compatible")
    if kind != "openai_compatible" and not encrypted:
        chat_oauth.deny("api_key_required", 422)

    draft = ModelProvider(
        id=body.provider_id,
        name=stored.name if stored is not None else "",
        kind=kind,
        base_url=egress.base_url,
        api_key_encrypted=encrypted,
        timeout_seconds=body.timeout_seconds,
    )
    result = gateway.test_connection(
        db,
        settings=settings,
        provider=draft,
        transport=getattr(request.app.state, "gateway_transport", None),
    )
    request.state.failure = result["error_code"]
    _audit(
        db,
        request,
        action="model.provider.test",
        result="allow" if result["ok"] else "deny",
        actor=principal.participant_id,
        target_type="model_provider",
        target_id=str(body.provider_id) if body.provider_id else None,
        details={
            "ok": result["ok"],
            "method": result["method"],
            "error_code": result["error_code"],
            "error_detail": result.get("error_detail"),
            "egress_address": egress.address,
        },
    )
    _commit(db)
    return result


# --- Model configs ---------------------------------------------------------


def _check_context_window(config: ModelConfig) -> None:
    """The chosen window never exceeds the declared maximum (§8)."""
    declared = min(filter(None, (config.context_window_declared, config.runtime_context)), default=None)
    if declared is not None and config.context_window > declared:
        raise DomainError(
            status_code=422,
            reason_code="context_exceeds_declared",
            message="the chosen context window exceeds the declared maximum",
        )


def _latest_revisions(
    db: Session, config_ids
) -> dict[uuid.UUID, ColleagueRevision]:
    """The active revision of the earliest colleague bound to each model, if any.

    One query for the whole list: the limits of a model depend on the
    ``max_tokens`` of the colleague that uses it.
    """
    ids = list(config_ids)
    if not ids:
        return {}
    latest = (
        select(
            ColleagueRevision.colleague_id,
            func.max(ColleagueRevision.revision_number).label("number"),
        )
        .group_by(ColleagueRevision.colleague_id)
        .subquery()
    )
    rows = db.execute(
        select(ColleagueRevision)
        .join(Colleague, Colleague.id == ColleagueRevision.colleague_id)
        .join(
            latest,
            and_(
                latest.c.colleague_id == ColleagueRevision.colleague_id,
                latest.c.number == ColleagueRevision.revision_number,
            ),
        )
        .where(ColleagueRevision.model_config_id.in_(ids))
        .order_by(Colleague.created_at, Colleague.id)
    ).scalars()
    revisions: dict[uuid.UUID, ColleagueRevision] = {}
    for revision in rows:
        revisions.setdefault(revision.model_config_id, revision)
    return revisions


@router.get("/model-configs")
def list_model_configs(
    request: Request,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "models:read")
    settings: Settings = get_settings(request)
    rows = list(
        db.execute(
            select(ModelConfig)
            .outerjoin(ChatPlan, ChatPlan.provider_id == ModelConfig.provider_id)
            .where(or_(ChatPlan.provider_id.is_(None), ChatPlan.owner_id == principal.participant_id))
            .order_by(ModelConfig.created_at)
        ).scalars()
    )
    provider_ids = {config.provider_id for config in rows}
    providers = (
        {
            provider.id: provider
            for provider in db.scalars(
                select(ModelProvider).where(ModelProvider.id.in_(list(provider_ids)))
            )
        }
        if provider_ids
        else {}
    )
    revisions = _latest_revisions(db, [config.id for config in rows])
    return {
        "configs": [
            model_config_dict(
                config, settings, providers.get(config.provider_id),
                revisions.get(config.id),
            )
            for config in rows
        ]
    }


@router.post("/model-configs", status_code=201)
def create_model_config(
    body: ModelConfigCreateRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "models:write")
    _require_admin(db, principal)
    settings: Settings = get_settings(request)
    provider = _provider_or_404(db, body.provider_id)
    _ordinary(provider)

    if "context_window" not in body.model_fields_set and body.context_window_declared:
        body.context_window = body.context_window_declared
    if body.context_window_declared and body.context_window > body.context_window_declared:
        chat_oauth.deny("context_exceeds_declared", 422)
    config = ModelConfig(
        id=uuid.uuid4(),
        manual_context=body.context_window_declared is not None,
        provider_id=body.provider_id,
        model_id=body.model_id,
        display_name=body.display_name,
        capabilities=body.capabilities,
        context_window=body.context_window,
        context_window_declared=body.context_window_declared,
        max_output_tokens=body.max_output_tokens,
        is_default=body.is_default,
        cost_input_per_1k=(
            Decimal(str(body.cost_input_per_1k))
            if body.cost_input_per_1k is not None
            else None
        ),
        cost_output_per_1k=(
            Decimal(str(body.cost_output_per_1k))
            if body.cost_output_per_1k is not None
            else None
        ),
        currency=body.currency.upper(),
    )
    _check_context_window(config)
    db.add(config)
    _audit(
        db,
        request,
        action="model.config.create",
        result="allow",
        actor=principal.participant_id,
        target_type="model_config",
        target_id=str(config.id),
    )
    _commit(db)
    return {"config": model_config_dict(config, settings, provider)}


@router.patch("/model-configs/{config_id}")
def patch_model_config(
    config_id: uuid.UUID,
    body: ModelConfigPatchRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "models:write")
    _require_admin(db, principal)
    settings: Settings = get_settings(request)
    config = _config_or_404(db, config_id)
    provider = _provider_or_404(db, config.provider_id)
    if provider.kind == plan_chat.KIND:
        _plan_owner(db, principal, provider)
        if not set(body.model_fields_set) <= PLAN_CONFIG_FIELDS:
            chat_oauth.deny("chatgpt_access", 403)
    else:
        _ordinary(provider)

    if body.display_name is not None:
        config.display_name = body.display_name
    if body.capabilities is not None:
        config.capabilities = body.capabilities
    if body.context_window is not None:
        config.context_window = body.context_window
    if "context_window_declared" in body.model_fields_set:
        config.context_window_declared = body.context_window_declared
        config.manual_context = body.context_window_declared is not None
    if ({"context_window", "context_window_declared"} & body.model_fields_set
            and config.context_window_declared and config.context_window > config.context_window_declared):
        chat_oauth.deny("context_exceeds_declared", 422)
    if "max_output_tokens" in body.model_fields_set:
        config.max_output_tokens = body.max_output_tokens
    if body.is_default is not None:
        config.is_default = body.is_default
    if body.is_enabled is not None:
        config.is_enabled = body.is_enabled
    if "cost_input_per_1k" in body.model_fields_set:
        config.cost_input_per_1k = (
            Decimal(str(body.cost_input_per_1k))
            if body.cost_input_per_1k is not None
            else None
        )
    if "cost_output_per_1k" in body.model_fields_set:
        config.cost_output_per_1k = (
            Decimal(str(body.cost_output_per_1k))
            if body.cost_output_per_1k is not None
            else None
        )
    if body.currency is not None:
        config.currency = body.currency.upper()
    _check_context_window(config)

    _audit(
        db,
        request,
        action="model.config.update",
        result="allow",
        actor=principal.participant_id,
        target_type="model_config",
        target_id=str(config.id),
    )
    _commit(db)
    revision = _latest_revisions(db, [config.id]).get(config.id)
    return {"config": model_config_dict(config, settings, provider, revision)}


@router.delete("/model-configs/{config_id}")
def delete_model_config(
    config_id: uuid.UUID,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "models:write")
    _require_admin(db, principal)
    config = _config_or_404(db, config_id)
    _ordinary(_provider_or_404(db, config.provider_id))

    revision_count = db.execute(
        select(func.count())
        .select_from(ColleagueRevision)
        .where(ColleagueRevision.model_config_id == config.id)
    ).scalar_one()
    if revision_count:
        raise DomainError(
            status_code=409,
            reason_code="model_config_in_use",
            message="disable the model config instead of deleting it",
        )

    _audit(
        db,
        request,
        action="model.config.delete",
        result="allow",
        actor=principal.participant_id,
        target_type="model_config",
        target_id=str(config.id),
    )
    db.delete(config)
    _commit(db)
    return {"status": "ok"}


@router.post("/model-configs/{config_id}/check")
def check_saved_model_config(
    config_id: uuid.UUID,
    request: Request,
    body: ModelConfigCheckRequest = ModelConfigCheckRequest(),
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    """One short request against the saved configuration (a real generation).

    Nothing from the request body can override what is checked: the stored
    model, provider and limits are used as they are. The answer text is not
    kept; the result carries the outcome, its reason and the limits that
    applied.
    """
    enforce_scope(principal, "models:write")
    _require_admin(db, principal)
    settings: Settings = get_settings(request)
    config = _config_or_404(db, config_id)
    provider = _provider_or_404(db, config.provider_id)
    if provider.kind == plan_chat.KIND:
        plan = db.get(ChatPlan, provider.id)
        if plan is None or plan.owner_id != principal.participant_id:
            chat_oauth.deny("chatgpt_access", 403)
    _require_enabled_provider(provider)

    limiter = _test_limiter(request, settings)
    if not limiter.allow(f"{principal.participant_id}:{provider.id}:{config.id}"):
        raise DomainError(
            status_code=429,
            reason_code="rate_limited",
            message="too many model checks; retry later",
        )

    result = gateway.check_model_config(
        db,
        settings=settings,
        config=config,
        transport=getattr(request.app.state, "gateway_transport", None),
    )
    result["limits"] = gateway.limits_dict(
        config, provider, _latest_revisions(db, [config.id]).get(config.id), settings
    )
    _audit(
        db,
        request,
        action="model.config.check",
        result="allow" if result["ok"] else "deny",
        actor=principal.participant_id,
        target_type="model_config",
        target_id=str(config.id),
        details={
            "ok": result["ok"],
            "error_code": result["error_code"],
            "duration_ms": result["duration_ms"],
        },
    )
    _commit(db)
    return result


# --- Colleagues ------------------------------------------------------------


@router.get("/colleagues")
def list_colleagues(
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "colleagues:read")
    colleagues = list(
        db.execute(select(Colleague).order_by(Colleague.created_at)).scalars()
    )
    result = []
    for colleague in colleagues:
        revision = gateway.active_revision(db, colleague.id)
        result.append(colleague_dict(colleague, revision))
    return {"colleagues": result}


@router.post("/colleagues", status_code=201)
def create_colleague(
    body: ColleagueCreateRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "colleagues:write")
    _require_admin(db, principal)
    # Review #4: the public mention namespace is shared by colleagues,
    # participants and technical handles; every writer takes the registry
    # advisory lock before reading or changing any handle or row.
    db.execute(text("select pg_advisory_xact_lock(hashtext('mention-registry'))"))
    if db.scalar(text("select 1 from reserved_mention where handle=:h"), {"h": body.handle}):
        lead.deny("handle_reserved", 409)
    # DOG-01: clear server-side diagnosis before the generic integrity error.
    if colleague_lifecycle.handle_taken(db, body.handle):
        raise colleague_lifecycle.handle_conflict_error(db, body.handle)
    if body.role == "system_secretary":
        try:
            _reject_second_system_secretary(db)
        except DomainError as exc:
            _audit(
                db,
                request,
                action="colleague.create",
                result="deny",
                actor=principal.participant_id,
                target_type="colleague",
                details={
                    "reason_code": exc.reason_code,
                    "role": body.role,
                },
            )
            db.commit()
            raise
    if body.role == "system_secretary" and body.kind == "external":
        raise _invalid_colleague_config(
            "the system secretary colleague must be internal"
        )
    if body.kind == "internal" and (body.external_model or body.external_harness):
        raise _invalid_colleague_config(
            "external model/harness info is only for an external colleague"
        )
    if body.kind == "internal":
        # An AppTrek-managed colleague needs a persona and a model binding.
        if not body.persona_text or not body.persona_text.strip():
            raise _invalid_colleague_config(
                "an internal colleague requires a persona text"
            )
        if body.model_config_id is None:
            raise _invalid_colleague_config(
                "an internal colleague requires a model config"
            )
        _require_enabled_config(db, body.model_config_id)
    else:
        # An external colleague works through its own harness; connecting an
        # AppTrek model provider is not allowed (ADR-057).
        if body.model_config_id is not None:
            raise _invalid_colleague_config(
                "an external colleague must not reference an AppTrek model config"
            )

    colleague = Colleague(
        id=uuid.uuid4(),
        name=body.name,
        handle=body.handle,
        portrait_path=body.portrait_path,
        role=body.role,
        status="active",
        kind=body.kind,
        created_by=principal.participant_id,
    )
    db.add(colleague)
    db.flush()
    revision: ColleagueRevision | None = None
    # DOG-01: every colleague (internal and external alike) gets its linked AI
    # participant right away: the 1:1 identity exists for project membership
    # without a manual "link" step in the card.
    try:
        participant = colleague_runtime.ensure_colleague_participant(db, colleague)
    except DomainError as exc:
        # No colleague without a usable identity; drop the pending rows so a
        # 409 does not leave a half-created colleague behind.
        db.rollback()
        _audit(
            db,
            request,
            action="colleague.create",
            result="deny",
            actor=principal.participant_id,
            target_type="colleague",
            details={
                "reason_code": exc.reason_code,
                "kind": body.kind,
            },
        )
        db.commit()
        raise
    colleague.participant_id = participant.id
    if body.kind == "internal":
        revision = ColleagueRevision(
            id=uuid.uuid4(),
            colleague_id=colleague.id,
            revision_number=1,
            persona_text=body.persona_text,
            model_config_id=body.model_config_id,
            temperature=Decimal(str(body.temperature)),
            max_tokens=body.max_tokens,
            created_by=principal.participant_id,
        )
        db.add(revision)
    elif body.persona_text:
        revision = ColleagueRevision(
            id=uuid.uuid4(),
            colleague_id=colleague.id,
            revision_number=1,
            persona_text=body.persona_text,
            model_config_id=None,
            temperature=Decimal(str(body.temperature)),
            max_tokens=body.max_tokens,
            created_by=principal.participant_id,
        )
        db.add(revision)
    if body.kind == "external":
        colleague.external_model = (body.external_model or "").strip() or None
        colleague.external_harness = (body.external_harness or "").strip() or None
    _audit(
        db,
        request,
        action="colleague.create",
        result="allow",
        actor=principal.participant_id,
        target_type="colleague",
        target_id=str(colleague.id),
        details={"kind": body.kind},
    )
    _commit(db)
    return {"colleague": colleague_dict(colleague, revision)}


@router.get("/colleagues/handle-availability")
def colleague_handle_availability(
    handle: str = Query(min_length=3, max_length=32, pattern=r"^[a-z0-9_.-]{3,32}$"),
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    """Live pre-check for the create/edit form (DOG-01). The server check on
    save still is the authority; this only makes the conflict visible early."""

    enforce_scope(principal, "colleagues:read")
    taken = colleague_lifecycle.handle_taken(db, handle)
    suggestion = (
        colleague_lifecycle.handle_suggestion(db, handle) if taken else None
    )
    return {
        "handle": handle,
        "available": not taken,
        "reason_code": "handle_taken" if taken else None,
        "suggestion": suggestion,
    }


@router.get("/colleagues/{colleague_id}")
def get_colleague(
    colleague_id: uuid.UUID,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "colleagues:read")
    colleague = _colleague_or_404(db, colleague_id)
    revision = gateway.active_revision(db, colleague.id)
    return {"colleague": colleague_dict(colleague, revision)}


@router.patch("/colleagues/{colleague_id}")
def patch_colleague(
    colleague_id: uuid.UUID,
    body: ColleaguePatchRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    """Regular colleague edit (ADR-057 + DOG-01).

    Kind change follows ADR-057. Name, handle, role (developer ↔ reviewer),
    avatar and external informational fields are edited here; identity,
    revisions and links persist. Unset fields stay untouched.
    """

    enforce_scope(principal, "colleagues:write")
    _require_admin(db, principal)
    # Review #4: registry advisory lock precedes every colleague row lock.
    db.execute(text("select pg_advisory_xact_lock(hashtext('mention-registry'))"))
    colleague = _colleague_or_404(db, colleague_id)
    kind_change = body.kind is not None and body.kind != colleague.kind
    if kind_change:
        # DOG-01.5 H2: the lead guard locks project rows BEFORE the colleague
        # row lock — the same order as the lifecycle endpoints.
        lead.protect(db, colleague.participant_id)
    db.refresh(colleague, with_for_update=True)
    fields = body.model_fields_set
    rename = body.handle is not None and body.handle != colleague.handle
    role_change = body.role is not None and body.role != colleague.role
    name_change = body.name is not None and body.name != colleague.name
    portrait_set = "portrait_path" in fields
    ext_model_set = "external_model" in fields
    ext_harness_set = "external_harness" in fields
    other_change = bool(
        role_change or name_change or rename or portrait_set
        or ext_model_set or ext_harness_set
    )
    if not kind_change and not other_change:
        # Nothing to change: an honest no-op without an audit event.
        revision = gateway.active_revision(db, colleague.id)
        return {"colleague": colleague_dict(colleague, revision)}

    if role_change and (
        colleague.role == "system_secretary" or body.role == "system_secretary"
    ):
        # The system secretary seat moves only through PUT /roles/secretary.
        lead.deny("transfer_secretary_first", 409)
    if (ext_model_set or ext_harness_set) and (body.kind or colleague.kind) != "external":
        raise _invalid_colleague_config(
            "external model/harness info is only for an external colleague"
        )

    previous_kind = colleague.kind
    if kind_change:
        lead.protect(db, colleague.participant_id, lock=False)
        if colleague.role == "system_secretary" and body.kind == "external":
            raise _invalid_colleague_config(
                "the system secretary colleague must be internal"
            )
        if db.scalar(select(ChatPlan.provider_id).where(ChatPlan.colleague_id == colleague_id, ChatPlan.shared_consent.is_(False))):
            chat_oauth.deny("chatgpt_access", 403)
        if body.kind == "external":
            # Only the kind changes; the model binding and persona stay in the
            # revision history but are not required for an external colleague.
            if body.model_config_id is not None or body.persona_text is not None:
                raise _invalid_colleague_config(
                    "switching to external must not carry a model config or persona"
                )
            colleague_runtime.ensure_colleague_participant(db, colleague)
            colleague.kind = "external"
        else:
            config_id = body.model_config_id
            active = gateway.active_revision(db, colleague.id)
            if config_id is not None:
                config = _require_enabled_config(db, config_id)
                persona = (
                    body.persona_text
                    or (active.persona_text if active is not None else None)
                    or colleague.name
                )
                revision = ColleagueRevision(
                    id=uuid.uuid4(),
                    colleague_id=colleague.id,
                    revision_number=gateway.next_revision_number(db, colleague.id),
                    persona_text=persona,
                    model_config_id=config.id,
                    temperature=active.temperature if active else Decimal("0.7"),
                    max_tokens=active.max_tokens if active else None,
                    created_by=principal.participant_id,
                )
                db.add(revision)
            else:
                if active is None or active.model_config_id is None:
                    raise _invalid_colleague_config(
                        "internal colleague requires a model config"
                    )
                _require_enabled_config(db, active.model_config_id)
            colleague.kind = "internal"

    actor = (
        db.get(Participant, colleague.participant_id)
        if colleague.participant_id is not None
        else None
    )
    if rename:
        db.execute(text("select pg_advisory_xact_lock(hashtext('mention-registry'))"))
        exclude_participant = actor.id if actor is not None else None
        if colleague_lifecycle.handle_taken(
            db,
            body.handle,
            exclude_colleague_id=colleague.id,
            exclude_participant_id=exclude_participant,
        ):
            raise colleague_lifecycle.handle_conflict_error(
                db,
                body.handle,
                exclude_colleague_id=colleague.id,
                exclude_participant_id=exclude_participant,
            )
        old_handles = {colleague.handle}
        if actor is not None:
            old_handles.add(actor.handle)
        for old in old_handles - {body.handle}:
            db.execute(
                text("insert into reserved_mention values (:h,:id) on conflict do nothing"),
                {"h": old, "id": colleague.id},
            )
        colleague.handle = body.handle
        if actor is not None:
            actor.handle = body.handle
        _audit(
            db,
            request,
            action="colleague.rename",
            result="allow",
            actor=principal.participant_id,
            target_type="colleague",
            target_id=str(colleague.id),
            details={"participant": str(actor.id) if actor is not None else None},
        )
    if name_change:
        colleague.name = body.name
        if actor is not None:
            actor.display_name = body.name[:200]
    if role_change:
        colleague.role = body.role
    if portrait_set:
        colleague.portrait_path = body.portrait_path
    if ext_model_set:
        colleague.external_model = (body.external_model or "").strip() or None
    if ext_harness_set:
        colleague.external_harness = (body.external_harness or "").strip() or None

    if kind_change:
        _audit(
            db,
            request,
            action="colleague.kind.change",
            result="allow",
            actor=principal.participant_id,
            target_type="colleague",
            target_id=str(colleague.id),
            details={"from": previous_kind, "to": colleague.kind},
        )
    if other_change:
        changed = sorted(
            name
            for name, flag in (
                ("name", name_change),
                ("handle", rename),
                ("role", role_change),
                ("portrait_path", portrait_set),
                ("external_model", ext_model_set),
                ("external_harness", ext_harness_set),
            )
            if flag
        )
        _audit(
            db,
            request,
            action="colleague.update",
            result="allow",
            actor=principal.participant_id,
            target_type="colleague",
            target_id=str(colleague.id),
            details={"fields": changed},
        )
    _commit(db)
    revision = gateway.active_revision(db, colleague.id)
    return {"colleague": colleague_dict(colleague, revision)}


@router.get("/colleagues/{colleague_id}/stats")
def get_colleague_stats(
    colleague_id: uuid.UUID,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    """Honest per-colleague counters (ADR-057).

    Work counters exist only when the colleague has a linked AI participant;
    without one there are no data, which is reported as ``null`` — never as a
    zero. ``model_runs_total`` is meaningful only for an internal colleague:
    AppTrek never ran a model for an external one, so ``null`` is reported
    instead of a fabricated zero.
    """

    enforce_scope(principal, "colleagues:read")
    colleague = _colleague_or_404(db, colleague_id)
    if colleague.participant_id is None:
        assignments_total = submissions_total = reviews_total = None
    else:
        pid = colleague.participant_id
        assignments_total = db.execute(
            select(func.count())
            .select_from(Assignment)
            .where(Assignment.participant_id == pid)
        ).scalar_one()
        # Same executor semantics as the codebase convention
        # (``executor_participant_id or created_by``).
        submissions_total = db.execute(
            select(func.count())
            .select_from(Submission)
            .where(
                or_(
                    Submission.executor_participant_id == pid,
                    Submission.executor_participant_id.is_(None)
                    & (Submission.created_by == pid),
                )
            )
        ).scalar_one()
        reviews_total = db.execute(
            select(func.count())
            .select_from(Review)
            .where(Review.reviewer_participant_id == pid)
        ).scalar_one()
    if colleague.kind == "internal":
        model_runs_total = db.execute(
            select(func.count())
            .select_from(ModelRun)
            .where(ModelRun.colleague_id == colleague.id)
        ).scalar_one()
    else:
        model_runs_total = None
    return {
        "stats": {
            "colleague_id": str(colleague.id),
            "kind": colleague.kind,
            "assignments_total": assignments_total,
            "submissions_total": submissions_total,
            "reviews_total": reviews_total,
            "model_runs_total": model_runs_total,
        }
    }


@router.get("/colleagues/{colleague_id}/revisions")
def list_colleague_revisions(
    colleague_id: uuid.UUID,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "colleagues:read")
    colleague = _colleague_or_404(db, colleague_id)
    rows = db.execute(
        select(ColleagueRevision)
        .where(ColleagueRevision.colleague_id == colleague.id)
        .order_by(ColleagueRevision.revision_number.desc())
    ).scalars()
    return {"revisions": [colleague_revision_dict(r) for r in rows]}


@router.post("/colleagues/{colleague_id}/revisions", status_code=201)
def append_colleague_revision(
    colleague_id: uuid.UUID,
    body: ColleagueRevisionCreateRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "colleagues:write")
    _require_admin(db, principal)
    if db.scalar(select(ChatPlan.provider_id).where(ChatPlan.colleague_id == colleague_id, ChatPlan.shared_consent.is_(False))):
        chat_oauth.deny("chatgpt_access", 403)
    colleague = _colleague_or_404(db, colleague_id)
    if colleague.status != "active":
        raise DomainError(
            status_code=409,
            reason_code="colleague_disabled",
            message="a disabled colleague cannot receive a revision",
        )
    if colleague.kind == "external":
        # Persona-only revision: an external colleague has no AppTrek model
        # binding, so a model config is neither required nor accepted.
        if body.model_config_id is not None:
            raise _invalid_colleague_config(
                "an external colleague revision must not reference an AppTrek model config"
            )
    elif body.model_config_id is None:
        raise _invalid_colleague_config(
            "an internal colleague revision requires a model config"
        )
    else:
        _require_enabled_config(db, body.model_config_id)

    revision = ColleagueRevision(
        id=uuid.uuid4(),
        colleague_id=colleague.id,
        revision_number=gateway.next_revision_number(db, colleague.id),
        persona_text=body.persona_text,
        model_config_id=body.model_config_id,
        temperature=Decimal(str(body.temperature)),
        max_tokens=body.max_tokens,
        created_by=principal.participant_id,
    )
    db.add(revision)
    _audit(
        db,
        request,
        action="colleague.revision.create",
        result="allow",
        actor=principal.participant_id,
        target_type="colleague",
        target_id=str(colleague.id),
        details={"revision_number": revision.revision_number},
    )
    _commit(db)
    return {"revision": colleague_revision_dict(revision)}


@router.post("/colleagues/{colleague_id}/disable")
def disable_colleague(
    colleague_id: uuid.UUID,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    """Reversible pause (DOG-01): no new assignments, no harness operations."""

    enforce_scope(principal, "colleagues:write")
    _require_admin(db, principal)
    colleague = _colleague_or_404(db, colleague_id)
    # DOG-01.5 H2: the lead guard locks project rows BEFORE the colleague
    # row, matching the archive paths (project -> Colleague -> Participant
    # -> Task -> Assignment).
    lead.protect(db, colleague.participant_id)
    db.refresh(colleague, with_for_update=True)
    lead.protect(db, colleague.participant_id, lock=False)
    if colleague.role == "system_secretary":
        lead.deny("transfer_secretary_first", 409)
    changed = colleague_lifecycle.disable(db, colleague, now=utcnow())
    if changed:
        _audit(
            db,
            request,
            action="colleague.disable",
            result="allow",
            actor=principal.participant_id,
            target_type="colleague",
            target_id=str(colleague.id),
        )
        _commit(db)
    revision = gateway.active_revision(db, colleague.id)
    return {"colleague": colleague_dict(colleague, revision)}


@router.post("/colleagues/{colleague_id}/enable")
def enable_colleague(
    colleague_id: uuid.UUID,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    """Return a disabled colleague to active (DOG-01)."""

    enforce_scope(principal, "colleagues:write")
    _require_admin(db, principal)
    colleague = _colleague_or_404(db, colleague_id)
    db.refresh(colleague, with_for_update=True)
    changed = colleague_lifecycle.enable(db, colleague, now=utcnow())
    if changed:
        _audit(
            db,
            request,
            action="colleague.enable",
            result="allow",
            actor=principal.participant_id,
            target_type="colleague",
            target_id=str(colleague.id),
        )
        _commit(db)
    revision = gateway.active_revision(db, colleague.id)
    return {"colleague": colleague_dict(colleague, revision)}


@router.post("/colleagues/{colleague_id}/archive")
def archive_colleague(
    colleague_id: uuid.UUID,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    """Team exit with history kept (DOG-01): the linked participant is
    archived, sessions and tokens are revoked, active assignments released."""

    enforce_scope(principal, "colleagues:write")
    _require_admin(db, principal)
    colleague = _colleague_or_404(db, colleague_id)
    # DOG-01.5 H2: project rows (lead guard) before the colleague row — the
    # same canonical order the archive service uses internally.
    lead.protect(db, colleague.participant_id)
    db.refresh(colleague, with_for_update=True)
    lead.protect(db, colleague.participant_id, lock=False)
    if colleague.role == "system_secretary":
        lead.deny("transfer_secretary_first", 409)
    changed = colleague_lifecycle.archive(
        db,
        colleague,
        actor_id=principal.participant_id,
        now=utcnow(),
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    if changed:
        _audit(
            db,
            request,
            action="colleague.archive",
            result="allow",
            actor=principal.participant_id,
            target_type="colleague",
            target_id=str(colleague.id),
        )
        _commit(db)
    revision = gateway.active_revision(db, colleague.id)
    return {"colleague": colleague_dict(colleague, revision)}


@router.post("/colleagues/{colleague_id}/restore")
def restore_colleague(
    colleague_id: uuid.UUID,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    """Restore an archived colleague as active (DOG-01). Old assignments,
    leases and revoked tokens are never revived."""

    enforce_scope(principal, "colleagues:write")
    _require_admin(db, principal)
    colleague = _colleague_or_404(db, colleague_id)
    db.refresh(colleague, with_for_update=True)
    changed = colleague_lifecycle.restore(db, colleague)
    if changed:
        _audit(
            db,
            request,
            action="colleague.restore",
            result="allow",
            actor=principal.participant_id,
            target_type="colleague",
            target_id=str(colleague.id),
        )
        _commit(db)
    revision = gateway.active_revision(db, colleague.id)
    return {"colleague": colleague_dict(colleague, revision)}


@router.post("/colleagues/participants/repair")
def repair_colleague_participants(
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    """Idempotent repair of legacy colleagues created without an AI identity.

    Existing records are not deleted: a missing 1:1 participant is created
    deterministically. A second call links nothing.
    """

    enforce_scope(principal, "colleagues:write")
    _require_admin(db, principal)
    if principal.auth_kind != "session":
        lead.deny()
    # DOG-01.5 H4: the mention-registry advisory lock is taken BEFORE any
    # colleague row lock. PATCH/PUT hold the registry and then wait for the
    # same rows; a row-first repair could deadlock with them.
    db.execute(text("select pg_advisory_xact_lock(hashtext('mention-registry'))"))
    rows = list(
        db.execute(
            select(Colleague)
            .where(Colleague.participant_id.is_(None))
            .order_by(Colleague.created_at)
            .with_for_update()
        ).scalars()
    )
    linked: list[str] = []
    for row in rows:
        participant = colleague_runtime.ensure_colleague_participant(db, row)
        if row.participant_id == participant.id:
            linked.append(str(row.id))
    if linked:
        _audit(
            db,
            request,
            action="colleague.participants.repair",
            result="allow",
            actor=principal.participant_id,
            target_type="colleague",
            details={"linked": linked},
        )
        _commit(db)
    total = db.scalar(select(func.count()).select_from(Colleague).where(Colleague.participant_id.is_not(None)))
    return {"linked": linked, "linked_count": len(linked), "with_participant": int(total or 0)}


@router.post("/colleagues/{colleague_id}/complete")
def complete_colleague(
    colleague_id: uuid.UUID,
    body: CompleteRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "models:write")
    _require_admin(db, principal)
    colleague = _colleague_or_404(db, colleague_id)
    _validate_messages(body.messages)
    settings: Settings = get_settings(request)

    if colleague.kind == "external":
        # ADR-057: an external colleague is driven by its own harness; the
        # AppTrek Model Gateway must not be called for it.
        _audit(
            db,
            request,
            action="model.run.complete",
            result="deny",
            actor=principal.participant_id,
            target_type="colleague",
            target_id=str(colleague_id),
            details={"reason_code": "colleague_external"},
        )
        db.commit()
        raise DomainError(
            status_code=409,
            reason_code="colleague_external",
            message="external colleague has no AppTrek model binding",
        )

    if body.project_id is not None:
        from app.models.project import Project

        if db.get(Project, body.project_id) is None:
            raise HTTPException(status_code=404, detail="project not found")
        # An instance administrator does not gain project membership; a run
        # charged to a project budget requires an active project role.
        _require_project_role(
            db, request, principal, body.project_id, roles=WRITE_ROLES
        )

    try:
        result = gateway.complete(
            db,
            settings=settings,
            actor_id=principal.participant_id,
            colleague_id=colleague_id,
            project_id=body.project_id,
            purpose=body.purpose,
            messages=body.messages,
            model_config_id=body.model_config_id,
            temperature=body.temperature,
            max_tokens=body.max_tokens,
            transport=getattr(request.app.state, "gateway_transport", None),
        )
    except DomainError as exc:
        _audit(
            db,
            request,
            action="model.run.complete",
            result="deny",
            actor=principal.participant_id,
            target_type="colleague",
            target_id=str(colleague_id),
            details={"reason_code": exc.reason_code},
        )
        db.commit()
        raise

    run = result["run"]
    _audit(
        db,
        request,
        action="model.run.complete",
        result="allow",
        actor=principal.participant_id,
        target_type="model_run",
        target_id=str(run.id),
        details={
            "actual_model_id": run.actual_model_id,
            "latency_ms": run.latency_ms,
        },
    )
    db.commit()
    return {"run": model_run_dict(run), "content": result["content"], "limits": result["limits"]}


# --- Runs ------------------------------------------------------------------


@router.get("/model-runs")
def list_model_runs(
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
    project_id: uuid.UUID | None = None,
    colleague_id: uuid.UUID | None = None,
    status: str | None = None,
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
) -> dict:
    enforce_scope(principal, "runs:read")
    admin = is_instance_admin(db, principal.participant_id)

    member_projects = select(Membership.scope_id).where(
        Membership.participant_id == principal.participant_id,
        Membership.scope_kind == "project",
        Membership.scope_id.is_not(None),
        Membership.archived_at.is_(None),
    )
    # Project runs are visible only to active project members, even for an
    # instance administrator. Installation-scope runs are installation data.
    if admin:
        stmt = select(ModelRun).where(
            or_(
                ModelRun.project_id.in_(member_projects),
                ModelRun.project_id.is_(None),
            )
        )
    else:
        stmt = select(ModelRun).where(
            ModelRun.project_id.in_(member_projects)
        )
    if project_id is not None:
        stmt = stmt.where(ModelRun.project_id == project_id)
    if colleague_id is not None:
        stmt = stmt.where(ModelRun.colleague_id == colleague_id)
    if status is not None:
        stmt = stmt.where(ModelRun.status == status)

    total = db.execute(
        select(func.count()).select_from(stmt.subquery())
    ).scalar_one()
    rows = db.execute(
        stmt.order_by(ModelRun.created_at.desc()).limit(limit).offset(offset)
    ).scalars()
    return {
        "runs": [model_run_dict(r) for r in rows],
        "total": total,
        "limit": limit,
        "offset": offset,
    }


@router.get("/model-runs/{run_id}")
def get_model_run(
    run_id: uuid.UUID,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "runs:read")
    run = db.get(ModelRun, run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="model run not found")
    if run.project_id is None:
        if not is_instance_admin(db, principal.participant_id):
            raise HTTPException(status_code=404, detail="model run not found")
    elif not _is_project_member(db, principal, run.project_id):
        raise HTTPException(status_code=404, detail="model run not found")
    return {"run": model_run_dict(run)}


# --- Budgets ---------------------------------------------------------------


def _installation_budget(db: Session) -> ModelBudget | None:
    return db.execute(
        select(ModelBudget).where(
            ModelBudget.scope == "installation",
            ModelBudget.scope_id.is_(None),
            ModelBudget.period == "monthly",
        )
    ).scalar_one_or_none()


def _upsert_budget(
    db: Session,
    *,
    scope: str,
    scope_id: uuid.UUID | None,
    body: BudgetUpsertRequest,
) -> ModelBudget:
    scope_filter = (
        ModelBudget.scope_id.is_(None)
        if scope_id is None
        else ModelBudget.scope_id == scope_id
    )
    budget = db.execute(
        select(ModelBudget).where(
            ModelBudget.scope == scope,
            scope_filter,
            ModelBudget.period == "monthly",
        )
    ).scalar_one_or_none()
    if budget is None:
        budget = ModelBudget(
            id=uuid.uuid4(),
            scope=scope,
            scope_id=scope_id,
            period="monthly",
            limit_amount=Decimal("0"),
            spent_amount=Decimal("0"),
            currency=body.currency.upper(),
        )
        db.add(budget)
    budget.limit_amount = Decimal(str(body.limit_amount))
    budget.currency = body.currency.upper()
    return budget


@router.get("/budget")
def get_installation_budget(
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "budget:read")
    _require_admin(db, principal)
    budget = _installation_budget(db)
    if budget is None:
        return {"budget": None}
    return {"budget": model_budget_dict(budget)}


@router.put("/budget")
def put_installation_budget(
    body: BudgetUpsertRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "budget:write")
    _require_admin(db, principal)
    budget = _upsert_budget(
        db, scope="installation", scope_id=None, body=body
    )
    _audit(
        db,
        request,
        action="budget.update",
        result="allow",
        actor=principal.participant_id,
        target_type="model_budget",
        target_id=str(budget.id),
        details={"scope": "installation"},
    )
    _commit(db)
    return {"budget": model_budget_dict(budget)}


@router.get("/projects/{project_id}/budget")
def get_project_budget(
    project_id: uuid.UUID,
    request: Request,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "budget:read")
    _require_project_role(
        db, request, principal, project_id, roles=READ_ROLES
    )
    budget = db.execute(
        select(ModelBudget).where(
            ModelBudget.scope == "project",
            ModelBudget.scope_id == project_id,
            ModelBudget.period == "monthly",
        )
    ).scalar_one_or_none()
    return {"budget": model_budget_dict(budget) if budget else None}


@router.put("/projects/{project_id}/budget")
def put_project_budget(
    project_id: uuid.UUID,
    body: BudgetUpsertRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "budget:write")
    _require_project_role(
        db, request, principal, project_id, roles=ADMIN_ROLES
    )
    from app.models.project import Project

    if db.get(Project, project_id) is None:
        raise HTTPException(status_code=404, detail="project not found")
    budget = _upsert_budget(
        db, scope="project", scope_id=project_id, body=body
    )
    _audit(
        db,
        request,
        action="budget.update",
        result="allow",
        actor=principal.participant_id,
        target_type="model_budget",
        target_id=str(budget.id),
        details={"scope": "project", "project_id": str(project_id)},
    )
    _commit(db)
    return {"budget": model_budget_dict(budget)}


def _ordinary(provider):
    if provider.kind == plan_chat.KIND:
        chat_oauth.deny("chatgpt_access", 403)


def _plan_owner(db: Session, principal: Principal, provider: ModelProvider) -> ChatPlan:
    """A plan provider belongs to its owner only; another admin gets the same refusal."""
    plan = db.get(ChatPlan, provider.id, with_for_update=True)
    if plan is None or plan.owner_id != principal.participant_id:
        chat_oauth.deny("chatgpt_access", 403)
    return plan


def _binding(db, request, project_id, principal, *, disconnect=False):
    settings = get_settings(request)
    if principal.auth_kind != "session" or not principal.session:
        chat_oauth.deny("chatgpt_access", 403)
    if getattr(request.state, "account_scope", False):
        # Account routes establish the owner and provider before reusing the device flow.
        return settings, request.state.account_plan
    stage = request.url.path.rsplit("/", 1)[-1]
    if stage != "status":
        request.state.diagnostic = ("auth", stage, principal.participant_id, project_id)
    if not disconnect:
        plan_chat.proxy(settings)
        _require_admin(db, principal)
        plan_chat.check_member(db, project_id, principal.participant_id, owner=True)
    plan = db.scalar(select(ChatPlan).where(ChatPlan.project_id == project_id).with_for_update())
    if plan and (plan.owner_id != principal.participant_id or (plan.shared_consent and not disconnect)):
        chat_oauth.deny("chatgpt_access", 403)
    return settings, plan


def _save_plan(db, request, plan, action, result="allow", reason=None):
    if getattr(request.state, "account_scope", False):
        _audit(db, request, action="chatgpt." + action, result=result, actor=plan.owner_id,
               target_type="model_provider", target_id=str(request.state.account_id), reason=reason)
        _commit(db)
        return
    _audit(db, request, action="chatgpt." + action, result=result, actor=plan.owner_id,
           target_type="project", target_id=str(plan.project_id), project_id=plan.project_id,
           reason=reason)
    _commit(db)


@router.post("/projects/{project_id}/chatgpt/disconnect")
def disconnect_plan(project_id: uuid.UUID, request: Request,
                    principal: Principal = Depends(require_csrf), db: Session = Depends(get_db)):
    settings, plan = _binding(db, request, project_id, principal, disconnect=True)
    revoked = True
    login = db.get(PlanLogin, project_id, with_for_update=True)
    if login and login.owner_id == principal.participant_id:
        if login.credentials and login.expires:
            try:
                revoked = chat_oauth.revoke(settings, chat_oauth.unseal(settings, login.credentials))
            except DomainError:
                revoked = False
        login.credentials = None
        login.pending = login.session_id = login.expires = None
        if not plan:
            _commit(db)
    if plan:
        if not getattr(request.state, "account_scope", False):
            account_key = uuid.uuid5(plan.owner_id, "provider-login/" + str(plan.provider_id))
            pending = db.get(PlanLogin, account_key, with_for_update=True)
            if pending and pending.owner_id == plan.owner_id:
                pending.credentials = pending.pending = pending.session_id = pending.expires = None
        plan.pending = plan.consent_at = None
        # Also remove credentials written by the earlier local-only prototype.
        if plan.credentials:
            try:
                old = chat_oauth.unseal(get_settings(request), plan.credentials)
                revoked = chat_oauth.revoke(settings, old) and revoked
                plan.credentials = chat_oauth.seal(get_settings(request),
                    {k: old.get(k) for k in ("client_id", "sub", "account_id") if old.get(k)})
            except (DomainError, KeyError, TypeError):
                revoked = False
                plan.credentials = None
        if getattr(request.state, "account_scope", False):
            plan.credentials = None
        _save_plan(db, request, plan, "disconnect")
    return {"connected": False, **({} if revoked else {"revocation_pending": True})}


class PlanPoll(BaseModel):
    operation_id: uuid.UUID


def _label(value) -> str | None:
    """A short printable display value, or ``None``; never a token or free-form body."""

    if isinstance(value, str) and 0 < len(value) <= 254 and value.isprintable() and value == value.strip():
        return value
    return None


@router.post("/projects/{project_id}/chatgpt/status")
def plan_status(project_id: uuid.UUID, response: Response, request: Request,
                principal: Principal = Depends(require_csrf), db: Session = Depends(get_db)):
    settings, plan = _binding(db, request, project_id, principal, disconnect=True)
    # The account address is display data for the owner only: never cached.
    response.headers["Cache-Control"] = "no-store"
    enabled = chat_oauth.enabled(settings)
    if enabled:
        try:
            plan_chat.parser()
        except DomainError:
            enabled = False
    _require_admin(db, principal)
    plan_chat.check_member(db, project_id, principal.participant_id, owner=True)
    from app.models.participant import Participant
    actor = db.scalar(select(Participant.id).join(Membership,
        Membership.participant_id == Participant.id).where(
            Participant.handle == "codex", Participant.kind == "ai", Participant.archived_at.is_(None),
            Membership.scope_kind == "project", Membership.scope_id == project_id,
            Membership.archived_at.is_(None)))
    revision = plan_chat.latest(db, plan) if plan else None
    model = db.get(ModelConfig, revision.model_config_id).model_id if revision else None
    connected, account_email, plan_type = False, None, None
    if plan and plan.consent_at and plan.credentials:
        try:
            saved = chat_oauth.unseal(settings, plan.credentials)
            connected = bool(saved.get("access_token"))
            # The account is shown only for a live binding; tokens never leave.
            account_email, plan_type = _label(saved.get("email")), _label(saved.get("plan_type"))
        except DomainError:
            connected = False
    return {"provider_id": plan.provider_id if plan else None, "enabled": enabled,
            "connected": connected, "model": model, "participant_id": actor,
            "revision": str(revision.id) if revision else None,
            "reason": (None if enabled else "secret_key_missing" if not settings.app_secret_key
                       else "chatgpt_proxy_required" if not settings.gateway_egress_proxy
                       else "chatgpt_stream_unavailable"),
            "account_email": account_email if connected else None,
            "plan_type": plan_type if connected else None}


# Device-code login (RFC 8628): the server shows a one-time code, the owner
# approves it in any browser and the server polls for the result. Registration
# precedes the model selection; no colleague is created on denial or expiry.

STATES = ("pending", "authorized", "denied", "expired", "failed", "cancelled")
MAX_ERRORS = 6
MAX_INTERVAL = 60


class PlanConsent(BaseModel):
    consent: Literal[True]
    shared: bool = False


class PlanSelection(PlanSetup):
    name: str | None = None
    revision: uuid.UUID | None
    operation_id: uuid.UUID


def _login(db, project_id, principal):
    login = db.get(PlanLogin, project_id, with_for_update=True)
    if (not login or login.owner_id != principal.participant_id
            or login.session_id != principal.session.id or not login.expires
            or login.expires <= utcnow()):
        chat_oauth.deny("chatgpt_state")
    return login


def _closed(attempt, state, error):
    """Forget the device code; only the outcome stays for later polls."""
    return {"state": state, "shared": attempt.get("shared", False), "operation_id": attempt["operation_id"],
            "consent_at": attempt.get("consent_at"), "error": error}


def _attempt(settings, login, operation_id):
    try:
        attempt = chat_oauth.unseal(settings, login.pending) if login.pending else None
    except DomainError:
        attempt = None
    if (not isinstance(attempt, dict) or attempt.get("state") not in STATES
            or attempt.get("operation_id") != str(operation_id)):
        chat_oauth.deny("chatgpt_state")
    return attempt


def _waiting(settings, login, session_id):
    """The attempt this session is still waiting for, so ``start`` stays idempotent."""
    if (not login or login.session_id != session_id or not login.expires or login.expires <= utcnow()
            or not login.pending):
        return None
    try:
        attempt = chat_oauth.unseal(settings, login.pending)
    except DomainError:
        return None
    if (isinstance(attempt, dict) and attempt.get("state") == "pending"
            and isinstance(attempt.get("expires_at"), (int, float)) and attempt["expires_at"] > time.time()):
        return attempt
    return None


def _reply(login, attempt):
    """Public state of an attempt: the one-time code only while pending, never a token."""
    state = attempt["state"]
    left = attempt["expires_at"] - time.time() if state == "pending" else (
        (login.expires - utcnow()).total_seconds() if state == "authorized" and login.expires else 0)
    reply = {"state": state, "remaining_s": max(0, int(left)),
             "interval": attempt["interval"] if state == "pending" else 0}
    if state == "pending":
        reply["user_code"] = attempt["user_code"]
    if attempt.get("error"):
        reply["error"] = attempt["error"]
    return reply


def _bound_sub(settings, plan):
    if not plan or not plan.credentials:
        return None
    try:
        return chat_oauth.unseal(settings, plan.credentials).get("sub")
    except DomainError:
        return None


def _poll_provider(settings, plan, login, attempt, now):
    """One provider poll of a live attempt; approval exchanges the code exactly once."""
    attempt["last_poll_at"] = now
    attempt["polls"] += 1
    saved, failure = None, None
    try:
        with plan_chat.auth_client(settings) as client:
            state, approval = chat_oauth.device_poll(client, attempt["device_auth_id"], attempt["user_code"])
            if state == "approved":
                saved = chat_oauth.device_exchange(client, approval)
    except (DomainError, httpx.HTTPError, ValueError, TypeError, KeyError) as exc:
        state, failure = "failed", getattr(exc, "reason_code", "chatgpt_auth")
    if state == "failed":
        return _closed(attempt, "failed", failure)
    if state == "pending":
        attempt["consecutive_errors"] = 0
    elif state == "slow_down":
        attempt["consecutive_errors"] = 0
        attempt["interval"] = min(attempt["interval"] + 5, MAX_INTERVAL)
    elif state == "error":
        attempt["consecutive_errors"] += 1
        if attempt["consecutive_errors"] >= MAX_ERRORS:
            return _closed(attempt, "failed", "chatgpt_provider_error")
    elif state == "denied":
        return _closed(attempt, "denied", "chatgpt_denied")
    elif state == "expired":
        return _closed(attempt, "expired", "chatgpt_expired")
    elif _bound_sub(settings, plan) in (None, saved["sub"]):
        login.credentials = chat_oauth.seal(settings, saved)
        login.expires = utcnow() + timedelta(minutes=10)
        return _closed(attempt, "authorized", None)
    else:
        return _closed(attempt, "failed", "chatgpt_account_changed")
    return attempt


@router.post("/projects/{project_id}/chatgpt/cancel")
def cancel_login(project_id: uuid.UUID, body: PlanPoll, request: Request,
                 principal: Principal = Depends(require_csrf), db: Session = Depends(get_db)):
    settings, _ = _binding(db, request, project_id, principal, disconnect=True)
    login = _login(db, project_id, principal)
    attempt = _attempt(settings, login, body.operation_id)
    request.state.operation = login.operation_id
    revoked = True
    if login.credentials:
        try:
            revoked = chat_oauth.revoke(settings, chat_oauth.unseal(settings, login.credentials))
        except DomainError:
            revoked = False
    login.credentials = None
    login.pending = chat_oauth.seal(settings, _closed(attempt, "cancelled", "chatgpt_cancelled"))
    _save_plan(db, request, login, "cancel")
    return {"revocation_pending": not revoked}


@router.post("/projects/{project_id}/chatgpt/start")
def start_login(project_id: uuid.UUID, body: PlanConsent, request: Request,
                principal: Principal = Depends(require_csrf), db: Session = Depends(get_db)):
    settings, _ = _binding(db, request, project_id, principal)
    if not chat_oauth.enabled(settings):
        chat_oauth.deny("chatgpt_disabled", 403)
    plan_chat.parser()
    login = db.get(PlanLogin, project_id, with_for_update=True)
    if login and login.owner_id != principal.participant_id:
        chat_oauth.deny("chatgpt_access", 403)
    attempt = _waiting(settings, login, principal.session.id)
    shared = body.shared and getattr(request.state, "account_scope", False)
    if attempt is None or attempt.get("shared", False) != shared:
        if not login:
            login = PlanLogin(project_id=project_id, owner_id=principal.participant_id)
            db.add(login)
        login.credentials = login.pending = None
        login.operation_id = uuid.uuid4()
        login.session_id = principal.session.id
        login.host_id = db.scalar(text("SELECT host_id FROM siwc_instance"))
        request.state.operation = login.operation_id
        try:
            with plan_chat.auth_client(settings) as client:
                code = chat_oauth.device_request(client)
        except (DomainError, httpx.HTTPError) as exc:
            login.session_id = login.expires = None
            reason = getattr(exc, "reason_code", "chatgpt_auth")
            _save_plan(db, request, login, "start", "deny", reason)
            chat_oauth.deny(reason)
        login.expires = utcnow() + timedelta(minutes=15)
        attempt = dict(code, shared=shared, state="pending", verification_url=chat_oauth.DEVICE_PAGE,
                       polls=0, last_poll_at=0, consecutive_errors=0,
                       consent_at=utcnow().isoformat(), operation_id=str(login.operation_id))
        login.pending = chat_oauth.seal(settings, attempt)
        _save_plan(db, request, login, "start")
    request.state.operation = login.operation_id
    return {"operation_id": login.operation_id, "user_code": attempt["user_code"],
            "verification_url": chat_oauth.DEVICE_PAGE, "interval": attempt["interval"],
            "expires_in": max(0, int(attempt["expires_at"] - time.time()))}


@router.post("/projects/{project_id}/chatgpt/poll")
def poll_login(project_id: uuid.UUID, body: PlanPoll, request: Request,
               principal: Principal = Depends(require_csrf), db: Session = Depends(get_db)):
    settings, plan = _binding(db, request, project_id, principal)
    login = _login(db, project_id, principal)
    attempt = _attempt(settings, login, body.operation_id)
    request.state.operation = login.operation_id
    if attempt["state"] == "pending":
        now = time.time()
        update = None
        if now >= attempt["expires_at"]:
            update = _closed(attempt, "expired", "chatgpt_expired")
        elif now >= attempt["last_poll_at"] + attempt["interval"]:
            # A signed-out legacy connection can still contain the former client's subject.
            current = plan
            if getattr(request.state, "account_scope", False) and plan and not plan.consent_at:
                current = None
            update = _poll_provider(settings, current, login, attempt, now)
        if update is not None:
            attempt = update
            login.pending = chat_oauth.seal(settings, attempt)
            if attempt["state"] == "pending":
                _commit(db)
            else:
                _save_plan(db, request, login, "poll", "allow" if attempt["state"] == "authorized"
                           else "deny", attempt.get("error"))
    if attempt["state"] not in ("pending", "authorized"):
        request.state.failure = attempt.get("error")
    return _reply(login, attempt)


def _catalog(request, settings, login, plan):
    if not (login or plan).credentials:
        chat_oauth.deny("chatgpt_state")
    saved = chat_oauth.unseal(settings, (login or plan).credentials)
    if not saved.get("access_token"):
        chat_oauth.deny("chatgpt_not_connected")
    try:
        return plan_chat.discover(settings, saved["access_token"])
    except httpx.TimeoutException:
        chat_oauth.deny("timeout")
    except httpx.HTTPError:
        chat_oauth.deny("provider_error")


@router.post("/projects/{project_id}/chatgpt/models")
def plan_models(project_id: uuid.UUID, request: Request, operation_id: uuid.UUID | None = None,
                principal: Principal = Depends(require_csrf), db: Session = Depends(get_db)):
    settings, plan = _binding(db, request, project_id, principal)
    login = _login(db, project_id, principal) if operation_id else None
    if login and login.operation_id != operation_id or not login and not plan:
        chat_oauth.deny("chatgpt_state")
    if login:
        attempt = _attempt(settings, login, operation_id)
        if attempt["state"] != "authorized":
            chat_oauth.deny("chatgpt_state")
        request.state.operation = login.operation_id
    catalog = _catalog(request, settings, login, plan)
    if login:
        # The selection reuses this snapshot and does not call the provider again.
        login.pending = chat_oauth.seal(settings, {**attempt, "catalog": list(catalog)[:500]})
        _commit(db)
    return {"models": list(catalog), "names": catalog}


@router.post("/projects/{project_id}/chatgpt/select")
def select_plan(project_id: uuid.UUID, body: PlanSelection, request: Request,
                principal: Principal = Depends(require_csrf), db: Session = Depends(get_db)):
    settings, plan = _binding(db, request, project_id, principal)
    login = _login(db, project_id, principal)
    attempt = _attempt(settings, login, body.operation_id)
    if attempt["state"] != "authorized" or not login.credentials:
        chat_oauth.deny("chatgpt_state")
    request.state.operation = login.operation_id
    if (plan_chat.latest(db, plan).id if plan else None) != body.revision:
        chat_oauth.deny("chatgpt_binding_conflict")
    catalog = attempt.get("catalog")
    if not isinstance(catalog, list):
        catalog = _catalog(request, settings, login, plan)
    if body.model_id not in catalog:
        chat_oauth.deny("chatgpt_model_unavailable")
    if not plan:
        plan = plan_chat.bind(db, project_id, principal.participant_id, body)
        if body.name and body.name.strip():
            db.get(ModelProvider, plan.provider_id).name = body.name.strip()[:200]
    else:
        plan_chat.select_model(db, plan, body)
    plan.shared_consent = False
    plan.credentials = login.credentials
    login.credentials = None
    plan.host_id = login.host_id
    login.pending = login.session_id = login.expires = None
    plan.consent_at = utcnow()
    _save_plan(db, request, plan, "select")
    return {"connected": True, "model": body.model_id}


# Account credentials belong to the owner. Signing in grants no project access.
# Use a namespaced staging key, independent of any project or colleague.
def _account_scope(db, request, principal, account_id, *, outbound=False):
    enforce_scope(principal, "models:write")
    _require_admin(db, principal)
    if principal.auth_kind != "session" or not principal.session:
        chat_oauth.deny("chatgpt_access", 403)
    settings = get_settings(request)
    owner = principal.participant_id
    plan = None
    if account_id.int:
        plan = db.get(ChatPlan, account_id, with_for_update=True)
        provider = db.get(ModelProvider, account_id, with_for_update=True)
        if (not provider or (plan and plan.owner_id != owner)
                or (not plan and (provider.kind != "openai_responses" or provider.created_by != owner))):
            chat_oauth.deny("chatgpt_access", 403)
        if outbound:
            _require_enabled_provider(provider)
        if plan and plan.project_id and outbound and not plan.shared_consent:
            plan_chat.check_member(db, plan.project_id, owner, owner=True)
    if outbound:
        plan_chat.proxy(settings)
    stage = request.url.path.rsplit("/", 1)[-1]
    if stage != "status":
        request.state.diagnostic = ("auth", stage, owner, None)
    request.state.account_scope = True
    request.state.account_plan = plan
    request.state.account_id = account_id
    return uuid.uuid5(owner, "provider-login/" + str(account_id))


@router.post("/model-accounts/{account_id}/status")
def account_status(account_id: uuid.UUID, request: Request, response: Response,
                   principal: Principal = Depends(require_csrf), db: Session = Depends(get_db)):
    _account_scope(db, request, principal, account_id)
    response.headers["Cache-Control"] = "no-store"
    plan = request.state.account_plan
    settings = get_settings(request)
    saved = {}
    if plan and plan.credentials and plan.consent_at:
        try:
            saved = chat_oauth.unseal(settings, plan.credentials)
        except DomainError:
            pass
    email = _label(saved.get("email"))
    masked = None
    if email and "@" in email:
        masked = email[:1] + "***@" + email.rsplit("@", 1)[1]
    enabled = chat_oauth.enabled(settings)
    stored = bool(saved.get("access_token"))
    return {"enabled": enabled, "connected": stored, "shared_consent": bool(plan and plan.shared_consent),
            "consent_version": plan.consent_at.isoformat() if stored else None,
            "needs_login": stored and not saved.get("refresh_token") and (saved.get("expires") or 0) <= time.time(),
            "account_email": masked, "reason": None if enabled else "chatgpt_disabled"}


class ConfirmAccountScope(BaseModel):
    consent: Literal[True]
    shared: Literal[True]
    consent_version: str


@router.post("/model-accounts/{account_id}/confirm-scope")
def confirm_account_scope(account_id: uuid.UUID, body: ConfirmAccountScope, request: Request,
                          principal: Principal = Depends(require_csrf), db: Session = Depends(get_db)):
    """Explicit, versioned owner consent. No external login or implicit membership."""
    _account_scope(db, request, principal, account_id, outbound=True)
    plan = request.state.account_plan
    settings = get_settings(request)
    if not chat_oauth.enabled(settings) or not plan or not plan.consent_at or not plan.credentials:
        chat_oauth.deny("chatgpt_not_connected", 409)
    if plan.shared_consent or plan.consent_at.isoformat() != body.consent_version:
        chat_oauth.deny("chatgpt_state", 409)
    saved = chat_oauth.unseal(settings, plan.credentials)
    if not saved.get("access_token") or (not saved.get("refresh_token") and (saved.get("expires") or 0) <= time.time()):
        chat_oauth.deny("chatgpt_not_connected", 409)
    plan.shared_consent = True
    plan.consent_at = utcnow()
    _save_plan(db, request, plan, "confirm_scope")
    return {"shared_consent": True}


@router.post("/model-accounts/{account_id}/start")
def account_start(account_id: uuid.UUID, body: PlanConsent, request: Request,
                  principal: Principal = Depends(require_csrf), db: Session = Depends(get_db)):
    key = _account_scope(db, request, principal, account_id, outbound=True)
    return start_login(key, body, request, principal, db)


@router.post("/model-accounts/{account_id}/poll")
def account_poll(account_id: uuid.UUID, body: PlanPoll, request: Request,
                 principal: Principal = Depends(require_csrf), db: Session = Depends(get_db)):
    key = _account_scope(db, request, principal, account_id, outbound=True)
    return poll_login(key, body, request, principal, db)


@router.post("/model-accounts/{account_id}/cancel")
def account_cancel(account_id: uuid.UUID, body: PlanPoll, request: Request,
                   principal: Principal = Depends(require_csrf), db: Session = Depends(get_db)):
    key = _account_scope(db, request, principal, account_id)
    return cancel_login(key, body, request, principal, db)


@router.post("/model-accounts/{account_id}/disconnect")
def account_disconnect(account_id: uuid.UUID, request: Request,
                       principal: Principal = Depends(require_csrf), db: Session = Depends(get_db)):
    key = _account_scope(db, request, principal, account_id)
    plan = request.state.account_plan
    if not plan:
        chat_oauth.deny("chatgpt_state")
    if plan.project_id:
        # Invalidate outstanding project logins as well as account logins.
        pending = db.get(PlanLogin, plan.project_id, with_for_update=True)
        if pending and pending.owner_id == principal.participant_id:
            pending.credentials = pending.pending = pending.session_id = pending.expires = None
    return disconnect_plan(key, request, principal, db)


class AccountFinish(PlanPoll):
    name: str
    timeout_seconds: int = 30


@router.post("/model-accounts/{account_id}/finish")
def account_finish(account_id: uuid.UUID, body: AccountFinish, request: Request,
                   principal: Principal = Depends(require_csrf), db: Session = Depends(get_db)):
    key = _account_scope(db, request, principal, account_id, outbound=True)
    settings = get_settings(request)
    if not chat_oauth.enabled(settings):
        chat_oauth.deny("chatgpt_disabled", 403)
    login = _login(db, key, principal)
    attempt = _attempt(settings, login, body.operation_id)
    if (attempt["state"] != "authorized" or not login.credentials
            or login.host_id != db.scalar(text("SELECT host_id FROM siwc_instance"))
            or not 1 <= body.timeout_seconds <= 600 or not 1 <= len(body.name.strip()) <= 200):
        chat_oauth.deny("chatgpt_state")
    plan = request.state.account_plan
    if not plan and account_id.int:
        if not attempt.get("shared"):
            chat_oauth.deny("chatgpt_access", 403)
        provider = _provider_or_404(db, account_id)
        provider.kind = plan_chat.KIND
        provider.api_key_encrypted = None
        provider.base_url = chat_oauth.RESOURCE
        provider.allow_unknown_cost = True
        provider.unknown_cost_reserve = provider.unknown_cost_reserve or 1
        plan = ChatPlan(provider_id=provider.id, owner_id=login.owner_id, host_id=login.host_id)
        db.add(plan)
    elif not plan:
        provider = ModelProvider(id=uuid.uuid4(), name=body.name.strip(),
                                 base_url=chat_oauth.RESOURCE, kind=plan_chat.KIND,
                                 timeout_seconds=body.timeout_seconds, created_by=login.owner_id,
                                 allow_unknown_cost=True, unknown_cost_reserve=1)
        db.add(provider)
        db.flush()
        plan = ChatPlan(provider_id=provider.id, owner_id=login.owner_id, host_id=login.host_id)
        db.add(plan)
    else:
        provider = _provider_or_404(db, account_id)
        saved = chat_oauth.unseal(settings, login.credentials)
        if plan.consent_at and _bound_sub(settings, plan) not in (None, saved["sub"]):
            chat_oauth.deny("chatgpt_account_changed")
    request.state.account_id = provider.id
    request.state.operation = login.operation_id
    if not attempt.get("shared") and plan.shared_consent:
        chat_oauth.deny("chatgpt_access", 403)
    plan.shared_consent = bool(attempt.get("shared"))
    plan.credentials, plan.host_id, plan.consent_at = login.credentials, login.host_id, utcnow()
    login.credentials = login.pending = login.session_id = login.expires = None
    db.flush()
    # A catalog error must not turn a successful login into a failed login.
    result = gateway.refresh_plan_models(db, settings=settings, provider=provider, plan=plan)
    _audit(db, request, action="model.provider.refresh_models",
           result="allow" if result["ok"] else "deny", actor=principal.participant_id,
           target_type="model_provider", target_id=str(provider.id),
           details={"created": result["created"], "error_code": result["error_code"]})
    _save_plan(db, request, plan, "connect")
    return {"connected": True, "provider_id": provider.id, "catalog_ok": result["ok"],
            "catalog_error": result.get("error_code")}


@router.put("/roles/secretary")
def transfer_secretary(body: RoleChange, request: Request,
                       principal: Principal = Depends(require_csrf), db: Session = Depends(get_db)):
    _require_admin(db, principal)
    if principal.auth_kind != "session":
        lead.deny()
    db.execute(text("select pg_advisory_xact_lock(hashtext('mention-registry'))"))
    db.execute(text("select pg_advisory_xact_lock(hashtext('secretary-seat'))"))
    current = db.scalar(select(Colleague).where(Colleague.role == "system_secretary").with_for_update())
    if ((current.id if current else None) != body.previous
            or (current.seat_version if current else 0) != body.version):
        _audit(db, request, action="secretary.transfer", result="deny", actor=principal.participant_id,
               reason="stale_assignment", details={"version":body.version,"previous":str(body.previous),
                                                    "candidate":str(body.candidate),"scope":"instance"})
        db.commit()
        lead.deny("stale_assignment", 409)
    new = db.get(Colleague, body.candidate, with_for_update=True)
    if not new or new == current or new.kind != "internal" or new.status != "active":
        lead.deny("invalid_candidate", 409)
    participant = colleague_runtime.ensure_colleague_participant(db, new)
    from app.models.instance_settings import InstanceSettings
    if db.scalar(select(InstanceSettings.stopped_all).where(InstanceSettings.id == 1).with_for_update(read=True)):
        lead.deny("stopped_installation", 409)
    db.refresh(participant, with_for_update=True)
    if participant.archived_at or participant.stopped:
        lead.deny("invalid_candidate", 409)
    if current:
        current.role = current.prior_role or "developer"
        current.prior_role = None
        db.flush()
    new.prior_role = new.role
    new.role = "system_secretary"
    new.seat_version = body.version + 1
    _audit(db, request, action="secretary.transfer", result="allow", actor=principal.participant_id,
           target_type="colleague", target_id=str(new.id),
           details={"previous": str(body.previous) if current else None, "candidate": str(new.id),
                    "version": new.seat_version, "scope": "instance"})
    _commit(db)
    return {"colleague": colleague_dict(new, gateway.active_revision(db, new.id))}


@router.put("/colleagues/{colleague_id}/identity")
def rename_colleague(colleague_id: uuid.UUID, body: IdentityChange, request: Request,
                     principal: Principal = Depends(require_csrf), db: Session = Depends(get_db)):
    _require_admin(db, principal)
    if principal.auth_kind != "session":
        lead.deny()
    db.execute(text("select pg_advisory_xact_lock(hashtext('mention-registry'))"))
    row = db.get(Colleague, colleague_id, with_for_update=True)
    if not row or row.handle != body.previous:
        lead.deny("stale_identity", 409)
    actor = colleague_runtime.ensure_colleague_participant(db, row)
    def taken(h):
        return (db.scalar(select(Participant.id).where(Participant.handle == h, Participant.id != actor.id))
                or db.scalar(select(Colleague.id).where(Colleague.handle == h, Colleague.id != row.id))
                or db.scalar(text("select 1 from reserved_mention where handle=:h and colleague_id<>:id"),
                             {"h": h, "id": row.id}))
    if taken(body.handle):
        suggestion = next(h for i in range(2, 10002) if not taken(h := f"{body.handle[:25]}-{i}"))
        raise DomainError(status_code=409, reason_code="handle_reserved", message=suggestion)
    for old in {row.handle, actor.handle} - {body.handle}:
        db.execute(text("insert into reserved_mention values (:h,:id) on conflict do nothing"),
                   {"h": old, "id": row.id})
    row.name = actor.display_name = body.name
    row.handle = actor.handle = body.handle
    _audit(db, request, action="colleague.rename", result="allow", actor=principal.participant_id,
           target_type="colleague", target_id=str(row.id), details={"participant": str(actor.id)})
    _commit(db)
    return {"colleague": colleague_dict(row, gateway.active_revision(db, row.id))}


@router.post("/colleagues/{colleague_id}/participant")
def link_identity(colleague_id: uuid.UUID, request: Request,
                  principal: Principal = Depends(require_csrf), db: Session = Depends(get_db)):
    _require_admin(db, principal)
    if principal.auth_kind != "session":
        lead.deny()
    db.execute(text("select pg_advisory_xact_lock(hashtext('mention-registry'))"))
    row = db.get(Colleague, colleague_id, with_for_update=True)
    if not row or row.status != "active":
        lead.deny("invalid_candidate",409)
    actor = colleague_runtime.ensure_colleague_participant(db,row)
    _audit(db, request, action="colleague.link", result="allow", actor=principal.participant_id,
           target_type="colleague", target_id=str(row.id), details={"participant":str(actor.id)})
    _commit(db)
    return {"participant_id":str(actor.id)}
