"""Owner-scoped text turns. No lead commands or externally supplied tools."""
import importlib
import uuid

from sqlalchemy import or_, select, text

from app.models.auth import ApiToken
from app.models.ai_profile import AIProfile
from app.models.collab import Discussion, Message
from app.models.gateway import ChatPlan, Colleague, ColleagueRevision, ModelConfig, ModelProvider
from app.models.participant import Participant
from app.models.project import Project
from app.policy.engine import evaluate
from app.services import chat_oauth as oauth, chat_session
from app.services.auth import utcnow
from app.services.membership import active_membership
from app.services.stops import check_stop

KIND = "chatgpt_plan"
deny = oauth.deny


def check_member(db, project_id, person_id, *, owner=False):
    person = db.get(Participant, person_id, populate_existing=True)
    project = db.get(Project, project_id, populate_existing=True)
    member = active_membership(db, participant_id=person_id, scope_kind="project", scope_id=project_id)
    if (not person or person.archived_at or not project or project.status != "active"
            or not member or person.kind != ("human" if owner else "ai")
            or (owner and (member.role != "owner" or project.owner_participant_id != person_id))
            or check_stop(db, project_id=project_id, participant_id=person_id)):
        deny("chatgpt_access", 403)
    decision = evaluate(db, participant=person, project_id=project_id, action="plan_chat",
                        task=None, membership=member)
    if decision.decision != "allow":
        deny("chatgpt_access", 403)
    return person


def bind(db, project_id, owner_id, setup):
    db.execute(text("SELECT pg_advisory_xact_lock(hashtext('external_lead:codex'))"))
    check_member(db, project_id, owner_id, owner=True)
    actor = check_member(db, project_id, setup.participant_id)
    profile = db.get(AIProfile, actor.id)
    if (actor.handle != "codex" or not profile or profile.model_config != {"runtime": "external_codex"}
            or db.scalar(select(Colleague.id).where(or_(Colleague.handle == actor.handle,
                                                         Colleague.participant_id == actor.id)))):
        deny("codex_identity_conflict")
    if db.scalar(select(ApiToken.id).where(
        ApiToken.lead_participant_id == actor.id, ApiToken.revoked_at.is_(None),
        or_(ApiToken.expires_at.is_(None), ApiToken.expires_at > utcnow())
    )):
        deny("codex_delegation_active")
    provider = ModelProvider(id=uuid.uuid4(), name="ChatGPT · " + str(project_id),
                             base_url=oauth.RESOURCE, kind=KIND, created_by=owner_id,
                             allow_unknown_cost=True, unknown_cost_reserve=1)
    db.add(provider)
    db.flush()
    config = ModelConfig(id=uuid.uuid4(), provider_id=provider.id, model_id=setup.model_id,
                         display_name=setup.model_id, capabilities={"streaming": True})
    colleague = Colleague(id=uuid.uuid4(), participant_id=actor.id, handle=actor.handle,
                          name=actor.display_name, created_by=owner_id, role="developer")
    db.add_all([config, colleague])
    db.flush()
    db.add(ColleagueRevision(colleague_id=colleague.id, revision_number=1,
                             persona_text=profile.persona or "Системный архитектор AppTrek",
                             model_config_id=config.id, created_by=owner_id))
    plan = ChatPlan(owner_id=owner_id, project_id=project_id, colleague_id=colleague.id,
                    provider_id=provider.id, host_id=uuid.uuid4())
    db.add(plan)
    db.flush()
    return plan


def authorize(db, settings, run, provider_id, *, publishing=False):
    if not oauth.enabled(settings) or run is None:
        deny("chatgpt_disabled", 403)
    plan = db.get(ChatPlan, provider_id, populate_existing=True, with_for_update=publishing)
    if not plan or plan.project_id != run.project_id or plan.colleague_id != run.colleague_id:
        deny("chatgpt_access", 403)
    trigger = db.get(Message, run.trigger_message_id, populate_existing=True)
    thread = db.get(Discussion, run.discussion_id, populate_existing=True)
    colleague = db.get(Colleague, run.colleague_id, populate_existing=True)
    if (not trigger or trigger.author_participant_id != plan.owner_id or trigger.hidden_at
            or trigger.moderated_at or trigger.current_revision_number != 1
            or not thread or thread.archived_at or thread.project_id != plan.project_id
            or trigger.discussion_id != thread.id or not colleague or colleague.status != "active"):
        deny("chatgpt_access", 403)
    check_member(db, plan.project_id, plan.owner_id, owner=True)
    check_member(db, plan.project_id, colleague.participant_id)
    if not plan.credentials or not plan.consent_at or trigger.created_at < plan.consent_at:
        deny("chatgpt_not_connected")
    chat_session.lookup(settings, plan)
    return plan


def parser():
    try:
        return importlib.import_module("app.services.chat_stream")
    except ModuleNotFoundError as exc:
        if exc.name != "app.services.chat_stream":
            raise
        deny("chatgpt_stream_unavailable", 503)


def proxy(settings):
    from app.services import gateway
    value = gateway.parse_egress_proxy(settings.gateway_egress_proxy)
    if not value:
        deny("chatgpt_proxy_required", 503)
    return value


def auth_client(settings):
    from app.services import gateway
    proxy_url = proxy(settings)
    return gateway._http_client(gateway.resolve_egress(oauth.ISSUER, settings),
                                timeout=12, transport=None, proxy_url=proxy_url)


def request_text(client, token, model_id, messages, max_chars):
    stream = parser()
    if [m["role"] for m in messages] != ["system", "user"]:
        deny("chatgpt_input")
    payload = {"model": model_id, "store": False, "stream": True,
               "instructions": messages[0]["content"],
               "input": [{"role": "user", "content": messages[1]["content"]}]}
    with client.stream("POST", oauth.RESOURCE + "/responses", json=payload,
                       headers={"Authorization": "Bearer " + token, "Accept": "text/event-stream"}) as response:
        if response.status_code != 200:
            if response.status_code == 429:
                raw = bytearray()
                for chunk in response.iter_bytes(2048):
                    raw.extend(chunk)
                    if len(raw) >= 4096:
                        break
                deny("chatgpt_quota" if b"subscription_sharing_usage_limit_exceeded" in raw
                     else "chatgpt_rate_limited")
            deny("chatgpt_auth" if response.status_code in (401, 403) else "chatgpt_provider_error")
        if not response.headers.get("content-type", "").startswith("text/event-stream"):
            deny("chatgpt_malformed")
        try:
            result = stream.parse_text_stream(response.iter_lines(), max_chars=max_chars)
        except stream.StreamError as exc:
            code = exc.code if exc.code in {"malformed", "incomplete", "refused", "tool_call",
                "limit", "provider_error", "quota", "rate_limited", "auth"} else "provider_error"
            deny("chatgpt_" + code)
        if not result.strip() or len(result) > max_chars:
            deny("chatgpt_malformed")
        return result
