"""Owner-scoped text turns. No lead commands or externally supplied tools."""
import importlib
import itertools
import re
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


def check_member(db, project_id, person_id, *, owner=False, human=False):
    person = db.get(Participant, person_id, populate_existing=True)
    project = db.get(Project, project_id, populate_existing=True)
    member = active_membership(db, participant_id=person_id, scope_kind="project", scope_id=project_id)
    if (not person or person.archived_at or not project or project.status != "active"
            or not member or person.kind != ("human" if owner or human else "ai")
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
                         display_name=setup.model_id, capabilities={})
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
    if not plan or (not plan.shared_consent and (
            plan.project_id != run.project_id or plan.colleague_id != run.colleague_id)):
        deny("chatgpt_access", 403)
    provider = db.get(ModelProvider, provider_id, populate_existing=True, with_for_update=publishing)
    config = db.get(ModelConfig, run.model_config_id, populate_existing=True, with_for_update=publishing)
    if (not provider or provider.kind != KIND or not provider.is_enabled or not config
            or config.provider_id != provider_id or not config.is_enabled or config.model_id != run.requested_model_id):
        deny("config_disabled", 409)
    trigger = db.get(Message, run.trigger_message_id, populate_existing=True)
    thread = db.get(Discussion, run.discussion_id, populate_existing=True)
    colleague = db.get(Colleague, run.colleague_id, populate_existing=True)
    if (not trigger or (not plan.shared_consent and trigger.author_participant_id != plan.owner_id) or trigger.hidden_at
            or trigger.moderated_at or trigger.current_revision_number != 1
            or not thread or thread.archived_at or thread.project_id != run.project_id
            or trigger.discussion_id != thread.id or not colleague or colleague.kind != "internal" or colleague.status != "active"):
        deny("chatgpt_access", 403)
    check_member(db, run.project_id, trigger.author_participant_id, owner=not plan.shared_consent, human=True)
    check_member(db, run.project_id, colleague.participant_id)
    sponsor = db.get(Participant, plan.owner_id, populate_existing=True)
    if not sponsor or sponsor.archived_at or check_stop(db, project_id=run.project_id, participant_id=plan.owner_id):
        deny("chatgpt_access", 403)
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


def _response_lines(response):
    """Some Responses streams arrive without a canonical SSE media type."""
    media = response.headers.get("content-type", "").partition(";")[0].strip().lower()
    response.encoding = "utf-8"
    lines = response.iter_lines()
    if media == "text/event-stream":
        return lines
    if media:
        deny("chatgpt_malformed")
    # A stream can omit Content-Type. Only admit an SSE prefix. The regular
    # parser still requires a matching, complete response before returning.
    for line in itertools.islice(lines, 16):
        if len(line) > 1_000_000:
            deny("chatgpt_limit")
        first = line.lstrip("\ufeff")
        if not first.strip():
            continue
        if first.startswith(("event:", "data:", ":")):
            return itertools.chain([first], lines)
        break
    deny("chatgpt_malformed")


CODEX = oauth.CHATGPT + "/backend-api/codex"
CODEX_RESPONSES = CODEX + "/responses"
CODEX_MODELS = CODEX + "/models"
CODEX_CLIENT_VERSION = "0.180.0"


MAX_RESPONSE_CHARS = 4 * 1024 * 1024


def plan_session_id(plan, run=None):
    """Stable ``session_id`` header of a plan."""
    scope = str(plan.provider_id)
    if run and plan.shared_consent:
        scope += f"/{plan.consent_at}/{run.project_id}/{run.colleague_id}/{run.discussion_id}"
    return str(uuid.uuid5(uuid.NAMESPACE_URL, "apptrek/codex/" + scope))


def request_text(client, token, model_id, messages, max_chars, *, metrics=None, session_id=None,
                 empty="chatgpt_malformed"):
    """One owner-scoped text turn; ``empty`` is the denial code for an answer without text."""
    stream = parser()
    if [m["role"] for m in messages] != ["system", "user"]:
        deny("chatgpt_input")
    payload = {"model": model_id, "store": False, "stream": True,
               "instructions": messages[0]["content"],
               "input": [{"role": "user", "content": messages[1]["content"]}]}
    headers = oauth.codex_headers(token)
    headers["Accept"] = "text/event-stream"
    headers["originator"] = "apptrek"
    headers["session_id"] = session_id or str(uuid.uuid5(uuid.NAMESPACE_URL,
        "apptrek/account/" + headers["ChatGPT-Account-ID"]))
    with client.stream("POST", CODEX_RESPONSES, json=payload, headers=headers) as response:
        if metrics is not None:
            metrics["http"] = response.status_code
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
        try:
            result = stream.parse_text_stream(_response_lines(response), max_chars=max_chars, metrics=metrics)
        except stream.StreamError as exc:
            code = exc.code if exc.code in {"malformed", "incomplete", "refused", "tool_call",
                "limit", "provider_error", "quota", "rate_limited", "auth"} else "provider_error"
            if code == "incomplete" and metrics and metrics.get("output_limited"):
                deny("chatgpt_limit")
            deny("chatgpt_" + code)
        if not result.strip():
            deny(empty)
        if len(result) > max_chars:
            deny("chatgpt_malformed")
        return result


class CatalogMetadata(dict):
    complete = False


def discover(settings, access, *, with_meta=False):
    from app.services import gateway
    target = gateway.resolve_egress(oauth.CHATGPT, settings)
    headers = oauth.codex_headers(access)
    headers["Accept"] = "application/json"
    headers["originator"] = "apptrek"
    with gateway._http_client(target, timeout=12, transport=None,
                              proxy_url=proxy(settings)) as client:
        response = client.get(CODEX_MODELS, params={"client_version": CODEX_CLIENT_VERSION},
                              headers=headers)
    if response.status_code != 200:
        deny(f"http_{response.status_code}")
    try:
        body = response.json()
        entries = body["models"]
        if not isinstance(entries, list):
            deny("chatgpt_malformed")
        models = {}
        meta = CatalogMetadata()
        meta.limits = {}
        meta.features = {}
        meta.complete = (not any(body.get(k) for k in ("has_more", "next", "next_page", "next_cursor"))
                         and body.get("total", len(entries)) == len(entries)
                         and all(isinstance(item, dict) and isinstance(item.get("slug"), str)
                                 and re.fullmatch(r"[a-zA-Z0-9._-]{1,128}", item["slug"])
                                 and item.get("visibility") in ("list", "hide") for item in entries))
        for item in entries:
            if not isinstance(item, dict) or item.get("visibility") != "list":
                continue
            slug = item.get("slug")
            if isinstance(slug, str) and re.fullmatch(r"[a-zA-Z0-9._-]{1,128}", slug):
                name = item.get("display_name")
                models[slug] = name[:160] if isinstance(name, str) and name else slug
                if with_meta:
                    # ``max_context_window`` is the plan's declared context; an
                    # entry that only states ``context_window`` still reports one.
                    if type(item.get("supports_streaming")) is bool:
                        meta.features[slug] = {"streaming": item["supports_streaming"]}
                    meta.limits[slug] = gateway.catalog_limits(item)
                    declared = gateway._declared_context(item)
                    meta[slug] = {"display_name": models[slug], "context_window_declared": declared}
    except (ValueError, KeyError, TypeError):
        deny("chatgpt_malformed")
    if not models:
        deny("chatgpt_no_models")
    return (models, meta) if with_meta else models


def latest(db, plan):
    return db.scalar(select(ColleagueRevision).where(
        ColleagueRevision.colleague_id == plan.colleague_id
    ).order_by(ColleagueRevision.revision_number.desc()).limit(1))


def select_model(db, plan, setup):
    colleague = db.get(Colleague, plan.colleague_id, with_for_update=True)
    if (not colleague or colleague.kind != "internal" or colleague.status != "active"
            or colleague.participant_id != setup.participant_id):
        deny("chatgpt_binding_conflict")
    check_member(db, plan.project_id, setup.participant_id)
    previous = latest(db, plan)
    if not previous:
        deny("chatgpt_binding_conflict")
    config = db.scalar(select(ModelConfig).where(
        ModelConfig.provider_id == plan.provider_id, ModelConfig.model_id == setup.model_id))
    if not config:
        config = ModelConfig(provider_id=plan.provider_id, model_id=setup.model_id,
                             display_name=setup.model_id, capabilities={})
        db.add(config)
        db.flush()
    if not config.is_enabled:
        deny("model_disabled")
    if previous.model_config_id != config.id:
        db.add(ColleagueRevision(colleague_id=colleague.id,
            revision_number=previous.revision_number + 1, model_config_id=config.id,
            persona_text=previous.persona_text, max_tokens=previous.max_tokens,
            temperature=previous.temperature, created_by=plan.owner_id))
        db.flush()
