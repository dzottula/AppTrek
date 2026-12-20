"""Model Gateway API (ТЗ-03 stage 1).

Providers, model configs, colleagues with append-only revisions, manual
completion runs, run journal and budgets. Mutating provider/config/budget and
colleague data is restricted to instance administrators. Every mutation is
audited; provider keys are never returned in plaintext.
"""

from __future__ import annotations

import secrets
import time
import uuid

import httpx
from decimal import Decimal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy import func, or_, select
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
    PlanCallback,
    PlanSetup,
    BudgetUpsertRequest,
    ColleagueCreateRequest,
    ColleagueRevisionCreateRequest,
    CompleteRequest,
    ModelConfigCreateRequest,
    ModelConfigPatchRequest,
    ModelProviderCreateRequest,
    ModelProviderPatchRequest,
    ModelProviderTestRequest,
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
from app.policy.engine import ADMIN_ROLES, READ_ROLES, WRITE_ROLES
from app.security.crypto import encrypt_secret
from app.services import gateway, plan_chat, chat_oauth, chat_session
from app.services.auth import utcnow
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
    target_type: str = "model_gateway",
    target_id: str | None = None,
    details: dict | None = None,
) -> None:
    record_audit(
        db,
        action=action,
        result=result,
        actor_participant_id=actor,
        target_type=target_type,
        target_id=target_id,
        request_id=request_id_var.get(),
        ip=client_ip(request),
        details=details,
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
    _ordinary(_provider_or_404(db, config.provider_id))
    if not config.is_enabled:
        raise DomainError(
            status_code=422,
            reason_code="invalid_model_config",
            message="model config is disabled",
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


@router.get("/model-providers")
def list_model_providers(
    request: Request,
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "models:read")
    _require_admin(db, principal)
    settings: Settings = get_settings(request)
    rows = db.execute(
        select(ModelProvider).order_by(ModelProvider.created_at)
    ).scalars()
    return {"providers": [model_provider_dict(p, settings) for p in rows]}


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
    return {"provider": model_provider_dict(provider, settings)}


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
    _ordinary(provider)

    egress: gateway.EgressTarget | None = None
    if body.name is not None:
        provider.name = body.name
    if body.base_url is not None:
        egress = gateway.resolve_egress(body.base_url, settings)
        provider.base_url = egress.base_url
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
    if body.timeout_seconds is not None:
        provider.timeout_seconds = body.timeout_seconds
    if body.max_output_tokens is not None:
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
    return {"provider": model_provider_dict(provider, settings)}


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


@router.post("/model-providers/{provider_id}/test")
def test_model_provider(
    provider_id: uuid.UUID,
    body: ModelProviderTestRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "models:write")
    _require_admin(db, principal)
    settings: Settings = get_settings(request)
    provider = _provider_or_404(db, provider_id)
    _ordinary(provider)

    limiter = _test_limiter(request, settings)
    if not limiter.allow(f"{principal.participant_id}:{provider.id}"):
        raise DomainError(
            status_code=429,
            reason_code="rate_limited",
            message="too many connection tests; retry later",
        )

    egress = gateway.resolve_egress(provider.base_url, settings)
    result = gateway.test_connection(
        db,
        settings=settings,
        provider=provider,
        model_id=body.model_id,
        transport=getattr(request.app.state, "gateway_transport", None),
    )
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
            "error_code": result["error_code"],
            "egress_address": egress.address,
        },
    )
    _commit(db)
    return result


# --- Model configs ---------------------------------------------------------


@router.get("/model-configs")
def list_model_configs(
    principal: Principal = Depends(get_principal),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "models:read")
    rows = db.execute(
        select(ModelConfig).order_by(ModelConfig.created_at)
    ).scalars()
    return {"configs": [model_config_dict(c) for c in rows]}


@router.post("/model-configs", status_code=201)
def create_model_config(
    body: ModelConfigCreateRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    enforce_scope(principal, "models:write")
    _require_admin(db, principal)
    _ordinary(_provider_or_404(db, body.provider_id))

    config = ModelConfig(
        id=uuid.uuid4(),
        provider_id=body.provider_id,
        model_id=body.model_id,
        display_name=body.display_name,
        capabilities=body.capabilities,
        context_window=body.context_window,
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
    return {"config": model_config_dict(config)}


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
    config = _config_or_404(db, config_id)
    _ordinary(_provider_or_404(db, config.provider_id))

    if body.display_name is not None:
        config.display_name = body.display_name
    if body.capabilities is not None:
        config.capabilities = body.capabilities
    if body.context_window is not None:
        config.context_window = body.context_window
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
    return {"config": model_config_dict(config)}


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
    _require_enabled_config(db, body.model_config_id)

    colleague = Colleague(
        id=uuid.uuid4(),
        name=body.name,
        handle=body.handle,
        portrait_path=body.portrait_path,
        role=body.role,
        status="active",
        created_by=principal.participant_id,
    )
    db.add(colleague)
    db.flush()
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
    _audit(
        db,
        request,
        action="colleague.create",
        result="allow",
        actor=principal.participant_id,
        target_type="colleague",
        target_id=str(colleague.id),
    )
    _commit(db)
    return {"colleague": colleague_dict(colleague, revision)}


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
    if db.scalar(select(ChatPlan.provider_id).where(ChatPlan.colleague_id == colleague_id)):
        chat_oauth.deny("chatgpt_access", 403)
    colleague = _colleague_or_404(db, colleague_id)
    if colleague.status != "active":
        raise DomainError(
            status_code=409,
            reason_code="colleague_disabled",
            message="a disabled colleague cannot receive a revision",
        )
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
    enforce_scope(principal, "colleagues:write")
    _require_admin(db, principal)
    colleague = _colleague_or_404(db, colleague_id)
    colleague.status = "disabled"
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
    _colleague_or_404(db, colleague_id)
    _validate_messages(body.messages)
    settings: Settings = get_settings(request)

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
    return {"run": model_run_dict(run), "content": result["content"]}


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


def _local_request(request, settings):
    return (chat_oauth.enabled(settings)
            and request.headers.get("origin") == settings.chatgpt_local_origin)


def _binding(db, request, project_id, principal, *, disconnect=False):
    settings = get_settings(request)
    if principal.auth_kind != "session" or not principal.session:
        chat_oauth.deny("chatgpt_access", 403)
    if not disconnect:
        if not _local_request(request, settings):
            chat_oauth.deny("chatgpt_login_origin", 403)
        plan_chat.proxy(settings)
        _require_admin(db, principal)
        plan_chat.check_member(db, project_id, principal.participant_id, owner=True)
    plan = db.scalar(select(ChatPlan).where(ChatPlan.project_id == project_id).with_for_update())
    if plan and plan.owner_id != principal.participant_id:
        chat_oauth.deny("chatgpt_access", 403)
    return settings, plan


def _save_plan(db, request, plan, action, result="allow"):
    _audit(db, request, action="chatgpt." + action, result=result, actor=plan.owner_id,
           target_type="project", target_id=str(plan.project_id))
    _commit(db)


@router.post("/projects/{project_id}/chatgpt/authorize")
def authorize_plan(project_id: uuid.UUID, body: PlanSetup, request: Request,
                   principal: Principal = Depends(require_csrf), db: Session = Depends(get_db)):
    settings, plan = _binding(db, request, project_id, principal)
    plan_chat.parser()
    if not plan:
        plan = plan_chat.bind(db, project_id, principal.participant_id, body)
    else:
        colleague = db.get(Colleague, plan.colleague_id)
        config = db.scalar(select(ModelConfig).where(ModelConfig.provider_id == plan.provider_id))
        if (not config or config.model_id != body.model_id or not colleague
                or colleague.participant_id != body.participant_id or colleague.status != "active"):
            chat_oauth.deny("chatgpt_binding_conflict")
        plan_chat.check_member(db, project_id, colleague.participant_id)
    url = chat_oauth.begin(settings, plan, principal.session.id, request.app.state.chat_sessions.boot)
    _save_plan(db, request, plan, "authorize")
    return {"url": url}


@router.post("/projects/{project_id}/chatgpt/callback")
def finish_plan(project_id: uuid.UUID, body: PlanCallback, request: Request,
                principal: Principal = Depends(require_csrf), db: Session = Depends(get_db)):
    settings, plan = _binding(db, request, project_id, principal)
    if not plan or not plan.pending:
        chat_oauth.deny("chatgpt_state")
    attempt = chat_oauth.unseal(settings, plan.pending)
    if (not secrets.compare_digest(attempt["state"], body.state)
            or attempt.get("boot") != request.app.state.chat_sessions.boot
            or attempt["session"] != str(principal.session.id)
            or attempt["redirect_uri"] != settings.chatgpt_local_origin + "/chatgpt-callback.html"):
        chat_oauth.deny("chatgpt_state")
    plan.pending = None
    try:
        if body.error or not body.code or time.time() >= attempt["expires"]:
            chat_oauth.deny()
        plan_chat.parser()
        with plan_chat.auth_client(settings) as client:
            credentials = chat_oauth.exchange(client, attempt, body.code, body.client_id)
        plan.credentials = chat_oauth.seal(settings, {
            "client_id": credentials["client_id"], "sub": credentials["sub"],
        })
        plan.consent_at = utcnow()
    except (DomainError, httpx.HTTPError):
        _save_plan(db, request, plan, "connect", "deny")
        chat_oauth.deny()
    key = chat_session.generation(plan)
    sessions = request.app.state.chat_sessions
    sessions.connect(key, credentials)
    try:
        _save_plan(db, request, plan, "connect")
    except Exception:
        sessions.disconnect(key[0])
        raise
    return {"connected": True}


@router.post("/projects/{project_id}/chatgpt/disconnect")
def disconnect_plan(project_id: uuid.UUID, request: Request,
                    principal: Principal = Depends(require_csrf), db: Session = Depends(get_db)):
    _, plan = _binding(db, request, project_id, principal, disconnect=True)
    if plan:
        plan.pending = plan.consent_at = None
        request.app.state.chat_sessions.disconnect(plan.provider_id)
        # Also remove credentials written by the earlier local-only prototype.
        if plan.credentials:
            try:
                old = chat_oauth.unseal(get_settings(request), plan.credentials)
                plan.credentials = chat_oauth.seal(get_settings(request),
                    {"client_id": old["client_id"], "sub": old["sub"]})
            except (DomainError, KeyError, TypeError):
                plan.credentials = None
        _save_plan(db, request, plan, "disconnect")
    return {"connected": False}


@router.post("/projects/{project_id}/chatgpt/status")
def plan_status(project_id: uuid.UUID, request: Request,
                principal: Principal = Depends(require_csrf), db: Session = Depends(get_db)):
    settings, plan = _binding(db, request, project_id, principal, disconnect=True)
    enabled = bool(_local_request(request, settings))
    if enabled:
        try:
            plan_chat.parser()
        except DomainError:
            enabled = False
    model = db.scalar(select(ModelConfig.model_id).where(
        ModelConfig.provider_id == plan.provider_id)) if plan else None
    connected = bool(plan and plan.consent_at and
                     request.app.state.chat_sessions.connected(chat_session.generation(plan)))
    return {"enabled": enabled, "connected": connected, "model": model}
