"""Email-bound, single-use invitations.

Acceptance is addressed by invitation id and the token travels in the request
body so it never lands in access logs. The legacy ``/invitations/{token}/accept``
form is still accepted as a deprecated alias for existing links.
"""

import uuid
from datetime import timedelta

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import (
    Principal,
    client_ip,
    enforce_scope,
    get_db,
    require_csrf,
)
from app.api.v1.schemas import (
    InvitationAcceptRequest,
    InvitationAcceptTotpRequest,
    InvitationCreateRequest,
)
from app.api.v1.serializers import participant_dict
from app.config import Settings
from app.core.logging import request_id_var
from app.models.invitation import Invitation
from app.models.participant import Participant
from app.security.tokens import constant_time_equal, generate_token, hash_token
from app.services.audit import record_audit
from app.services.auth import (
    begin_password_login,
    create_session,
    normalize_email,
    record_login_attempt,
    utcnow,
    verify_second_factor,
)
from app.services.membership import (
    INSTANCE_ROLES,
    PROJECT_ROLES,
    active_membership,
    is_instance_admin,
    is_project_admin,
    project_exists,
    project_role_rank,
    upsert_membership,
)
from app.services.participants import (
    create_human,
    find_account_by_email,
    find_participant_by_handle,
    resolve_handle,
)

router = APIRouter()


def _valid_email(email: str) -> str:
    normalized = normalize_email(email)
    if "@" not in normalized or "." not in normalized.split("@")[-1]:
        raise HTTPException(status_code=422, detail="invalid email")
    return normalized


def _audit(
    db: Session,
    request: Request,
    *,
    action: str,
    result: str,
    actor_participant_id,
    invitation: Invitation,
    reason: str | None = None,
) -> None:
    record_audit(
        db,
        action=action,
        result=result,
        actor_participant_id=actor_participant_id,
        target_type="invitation",
        target_id=str(invitation.id),
        project_id=invitation.project_id,
        reason=reason,
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )


def _resolve_invitation(
    db: Session,
    reference: str,
    body_token: str | None,
    *,
    lock: bool = True,
    require_token: bool = True,
) -> tuple[Invitation | None, bool]:
    """Resolve by invitation id (token in body) or legacy token in the path.

    Returns ``(invitation, deprecated)``. A UUID reference must be paired with a
    matching token in the body; anything else is treated as a legacy token.
    """

    try:
        invitation_id = uuid.UUID(reference)
    except ValueError:
        invitation_id = None

    if invitation_id is not None:
        stmt = select(Invitation).where(Invitation.id == invitation_id)
        if lock:
            stmt = stmt.with_for_update()
        invitation = db.execute(stmt).scalar_one_or_none()
        if invitation is None:
            return None, False
        if require_token:
            if body_token is None:
                raise HTTPException(
                    status_code=422, detail="invitation token required"
                )
            if not constant_time_equal(
                hash_token(body_token), invitation.token_hash
            ):
                return None, False
        return invitation, False

    stmt = select(Invitation).where(
        Invitation.token_hash == hash_token(reference)
    )
    if lock:
        stmt = stmt.with_for_update()
    return db.execute(stmt).scalar_one_or_none(), True


def _validate_pending(invitation: Invitation, now) -> None:
    if invitation.revoked_at is not None:
        raise HTTPException(status_code=400, detail="invitation revoked")
    if invitation.accepted_at is not None:
        raise HTTPException(status_code=409, detail="invitation already accepted")
    if invitation.expires_at <= now:
        raise HTTPException(status_code=400, detail="invitation expired")


def _check_inviter_rank(db: Session, invitation: Invitation) -> None:
    """The inviter must still hold the role they are granting."""

    if invitation.project_id is None:
        return
    if invitation.role == "owner":
        raise HTTPException(status_code=400, detail="invalid invitation role")
    creator = active_membership(
        db,
        participant_id=invitation.created_by,
        scope_kind="project",
        scope_id=invitation.project_id,
    )
    if creator is None or creator.role not in PROJECT_ROLES:
        raise HTTPException(
            status_code=403, detail="inviter is no longer a project administrator"
        )
    if project_role_rank(creator.role) < project_role_rank(invitation.role):
        raise HTTPException(
            status_code=403,
            detail="inviter may not grant a role above their own",
        )


def _apply_membership(
    db: Session, invitation: Invitation, participant: Participant, now
) -> None:
    if invitation.project_id is not None:
        if invitation.role not in PROJECT_ROLES or invitation.role == "owner":
            raise HTTPException(status_code=400, detail="invalid invitation role")
        upsert_membership(
            db,
            participant_id=participant.id,
            scope_kind="project",
            scope_id=invitation.project_id,
            role=invitation.role,
            now=now,
        )
    else:
        if invitation.role not in INSTANCE_ROLES:
            raise HTTPException(status_code=400, detail="invalid invitation role")
        upsert_membership(
            db,
            participant_id=participant.id,
            scope_kind="instance",
            scope_id=None,
            role=invitation.role,
            now=now,
        )


def _finish_acceptance(
    db: Session,
    request: Request,
    *,
    invitation: Invitation,
    participant: Participant,
    raw_session_token: str,
    csrf_token: str,
    now,
    deprecated: bool,
) -> JSONResponse:
    settings: Settings = request.app.state.settings
    invitation.accepted_at = now
    _audit(
        db,
        request,
        action="invitation.accept",
        result="allow",
        actor_participant_id=participant.id,
        invitation=invitation,
    )
    db.commit()
    response = JSONResponse(
        {
            "participant": participant_dict(participant),
            "csrf_token": csrf_token,
            "role": invitation.role,
            "deprecated": deprecated,
        }
    )
    response.set_cookie(
        key=settings.session_cookie_name,
        value=raw_session_token,
        max_age=settings.session_ttl_hours * 3600,
        httponly=True,
        samesite="lax",
        secure=settings.session_cookie_secure,
        path="/",
    )
    return response


@router.post("/invitations", status_code=201)
def create_invitation(
    body: InvitationCreateRequest,
    request: Request,
    principal: Principal = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> dict:
    settings: Settings = request.app.state.settings
    enforce_scope(principal, "invitations:write")
    email = _valid_email(body.email)
    now = utcnow()

    if body.project_id is not None:
        if not project_exists(db, body.project_id):
            raise HTTPException(status_code=404, detail="project not found")
        if not is_project_admin(
            db,
            participant_id=principal.participant_id,
            project_id=body.project_id,
        ):
            raise HTTPException(
                status_code=403, detail="project administrator role required"
            )
        if body.role not in PROJECT_ROLES:
            raise HTTPException(status_code=422, detail="invalid project role")
        if body.role == "owner":
            raise HTTPException(
                status_code=422,
                detail="ownership cannot be granted by invitation",
            )
        creator = active_membership(
            db,
            participant_id=principal.participant_id,
            scope_kind="project",
            scope_id=body.project_id,
        )
        if creator is None or project_role_rank(creator.role) < project_role_rank(
            body.role
        ):
            raise HTTPException(
                status_code=403,
                detail="cannot grant a role above your own",
            )
    else:
        if not is_instance_admin(db, principal.participant_id):
            raise HTTPException(
                status_code=403, detail="instance administrator role required"
            )
        if body.role not in INSTANCE_ROLES:
            raise HTTPException(status_code=422, detail="invalid instance role")

    raw_token = generate_token("inv_")
    invitation = Invitation(
        id=uuid.uuid4(),
        token_hash=hash_token(raw_token),
        email=email,
        project_id=body.project_id,
        role=body.role,
        created_by=principal.participant_id,
        created_at=now,
        expires_at=now + timedelta(hours=settings.invitation_ttl_hours),
    )
    db.add(invitation)
    record_audit(
        db,
        action="invitation.create",
        result="allow",
        actor_participant_id=principal.participant_id,
        target_type="invitation",
        target_id=str(invitation.id),
        project_id=body.project_id,
        request_id=request_id_var.get(),
        ip=client_ip(request),
    )
    db.commit()
    return {
        "id": str(invitation.id),
        "token": raw_token,
        "email": invitation.email,
        "project_id": str(invitation.project_id) if invitation.project_id else None,
        "role": invitation.role,
        "expires_at": invitation.expires_at.isoformat(),
    }


@router.post("/invitations/{reference}/accept")
def accept_invitation(
    reference: str,
    body: InvitationAcceptRequest,
    request: Request,
    db: Session = Depends(get_db),
):
    settings: Settings = request.app.state.settings
    now = utcnow()
    email = _valid_email(body.email)

    invitation, deprecated = _resolve_invitation(db, reference, body.token)
    if invitation is None:
        raise HTTPException(status_code=404, detail="invitation not found")
    _validate_pending(invitation, now)
    if invitation.email != email:
        raise HTTPException(
            status_code=403, detail="invitation email does not match"
        )
    _check_inviter_rank(db, invitation)

    hasher = request.app.state.password_hasher
    account = find_account_by_email(db, email, lock=True)
    if account is not None:
        if not hasher.verify(account.password_hash, body.password):
            raise HTTPException(
                status_code=400, detail="password does not match existing account"
            )
        participant = db.get(Participant, account.participant_id)
        if participant is None or participant.archived_at is not None:
            raise HTTPException(status_code=403, detail="account is unavailable")
    else:
        if body.display_name is None:
            raise HTTPException(
                status_code=422,
                detail="display name is required for a new account",
            )
        requested_handle = (body.handle or "").strip()
        if (
            requested_handle
            and find_participant_by_handle(db, requested_handle) is not None
        ):
            raise HTTPException(
                status_code=409, detail="handle already taken"
            )
        handle = resolve_handle(db, handle=requested_handle, email=email)
        participant, account = create_human(
            db,
            handle=handle,
            display_name=body.display_name,
            email=email,
            password_hash=hasher.hash(body.password),
            now=now,
        )

    login = begin_password_login(
        db,
        settings=settings,
        account=account,
        now=now,
        ip=client_ip(request),
        user_agent=request.headers.get("user-agent"),
        purpose="invitation",
        invitation_id=invitation.id,
    )
    record_login_attempt(db, email=email, ip=client_ip(request), success=True)
    if login.totp_required:
        _audit(
            db,
            request,
            action="invitation.accept.password",
            result="allow",
            actor_participant_id=participant.id,
            invitation=invitation,
        )
        db.commit()
        return JSONResponse(
            {
                "totp_required": True,
                "challenge_id": str(login.challenge.id),
                "deprecated": deprecated,
            }
        )

    _apply_membership(db, invitation, participant, now)
    return _finish_acceptance(
        db,
        request,
        invitation=invitation,
        participant=participant,
        raw_session_token=login.raw_token,
        csrf_token=login.csrf_token,
        now=now,
        deprecated=deprecated,
    )


@router.post("/invitations/{reference}/accept/totp")
def accept_invitation_totp(
    reference: str,
    body: InvitationAcceptTotpRequest,
    request: Request,
    db: Session = Depends(get_db),
):
    settings: Settings = request.app.state.settings
    now = utcnow()

    invitation, deprecated = _resolve_invitation(
        db, reference, body.token, require_token=False
    )
    if invitation is None:
        raise HTTPException(status_code=404, detail="invitation not found")
    _validate_pending(invitation, now)
    _check_inviter_rank(db, invitation)

    result = verify_second_factor(
        db,
        settings=settings,
        challenge_id=body.challenge_id,
        code=body.code,
        ip=client_ip(request),
        now=now,
        purpose="invitation",
        invitation_id=invitation.id,
        expected_email=invitation.email,
    )
    if result.status_code == 429:
        _audit(
            db,
            request,
            action="invitation.accept.totp",
            result="deny",
            actor_participant_id=(
                result.account.participant_id if result.account else None
            ),
            invitation=invitation,
            reason="rate_limited",
        )
        db.commit()
        raise HTTPException(
            status_code=429,
            detail="too many second-factor attempts",
            headers={"Retry-After": str(result.retry_after or 0)},
        )
    if not result.ok:
        _audit(
            db,
            request,
            action="invitation.accept.totp",
            result="deny",
            actor_participant_id=(
                result.account.participant_id if result.account else None
            ),
            invitation=invitation,
            reason=result.reason,
        )
        db.commit()
        raise HTTPException(status_code=401, detail="invalid challenge")

    participant = db.get(Participant, result.account.participant_id)
    if participant is None or participant.archived_at is not None:
        raise HTTPException(status_code=403, detail="account is unavailable")
    _apply_membership(db, invitation, participant, now)
    raw_token, csrf_token, _session = create_session(
        db,
        participant_id=participant.id,
        settings=settings,
        ip=client_ip(request),
        user_agent=request.headers.get("user-agent"),
    )
    return _finish_acceptance(
        db,
        request,
        invitation=invitation,
        participant=participant,
        raw_session_token=raw_token,
        csrf_token=csrf_token,
        now=now,
        deprecated=deprecated,
    )
