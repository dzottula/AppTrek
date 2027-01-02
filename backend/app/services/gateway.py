"""OpenAI-compatible Model Gateway (ТЗ-03 stage 1).

The gateway is the only place that talks to a model provider. It never retries
and never substitutes a different model (ADR-050): a request either reaches the
configured provider or is recorded as a failure. Every call, including timeouts,
provider errors and budget rejections, leaves a ``model_run`` row. Provider keys
are decrypted only in-memory for the outbound request and are never logged or
persisted in ``model_run`` / audit records.
"""

from __future__ import annotations

import base64
import hashlib
import ipaddress
import json
import socket
import threading
import time
import uuid
from collections import deque
from dataclasses import dataclass
from decimal import Decimal
from urllib.parse import urlsplit, urlunsplit

import httpx
from app.services import model_protocol
from sqlalchemy import select
from sqlalchemy.engine import Connection
from sqlalchemy.orm import Session

from app.config import Settings
from app.core.errors import DomainError
from app.services import chat_oauth, plan_chat, output_limits
from app.services.auth import utcnow
from app.services.diagnostics import observe
from app.models.gateway import (
    Colleague,
    ColleagueRevision,
    ModelBudget,
    ModelConfig,
    ModelProvider,
    ModelRun,
)
from app.security.crypto import SecretCipherError, decrypt_secret_any

# --- Egress / SSRF validation ---------------------------------------------


def parse_egress_allowlist(raw: str) -> set[str]:
    entries: set[str] = set()
    for item in (raw or "").split(","):
        value = item.strip().lower()
        if value:
            entries.add(value)
    return entries


def _host_allowed(host: str, port: int, allowlist: set[str]) -> bool:
    host = host.lower()
    return host in allowlist or f"{host}:{port}" in allowlist


# Cloud metadata endpoints are refused even if someone adds them to the
# allowlist: they are never a legitimate model or git endpoint.
_METADATA_ADDRESSES = frozenset(
    {
        ipaddress.ip_address("169.254.169.254"),
        ipaddress.ip_address("fd00:ec2::254"),
    }
)
_EXTRA_FORBIDDEN = (
    ipaddress.ip_network("192.0.0.0/24"),
)


def _is_forbidden_address(
    address: ipaddress.IPv4Address | ipaddress.IPv6Address,
) -> bool:
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
        address = address.ipv4_mapped
    if address in _METADATA_ADDRESSES:
        return True
    if any(address in network for network in _EXTRA_FORBIDDEN):
        return True
    # ``is_global`` is False for loopback, private, link-local, unspecified,
    # multicast, shared address space and other special-purpose ranges.
    return not address.is_global


@dataclass(frozen=True)
class EgressTarget:
    """A validated egress endpoint with its pinned resolution.

    ``address`` is the exact IP the client must connect to; ``host``/``port``
    are kept for the HTTP ``Host`` header and TLS SNI so the request is still
    verified against the configured name.
    """

    scheme: str
    host: str
    port: int
    address: str
    base_url: str


def _resolve_addresses(host: str, port: int) -> list[str]:
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except OSError as exc:
        raise _invalid_base_url("base_url host cannot be resolved") from exc
    addresses: list[str] = []
    for info in infos:
        sockaddr = info[4]
        if not sockaddr:
            continue
        raw = sockaddr[0]
        try:
            parsed = ipaddress.ip_address(raw)
        except ValueError:  # pragma: no cover - defensive
            continue
        if str(parsed) not in addresses:
            addresses.append(str(parsed))
    if not addresses:
        raise _invalid_base_url("base_url host cannot be resolved")
    return addresses


def resolve_egress(base_url: str, settings: Settings) -> EgressTarget:
    """Validate scheme/allowlist and pin the addresses a host resolves to.

    Every address returned by DNS is checked; a host that resolves to a mix of
    public and private addresses is rejected unless it is explicitly
    allowlisted. The caller connects to the returned ``address`` only, so a DNS
    answer that changes between validation and connection (rebinding) has no
    effect.
    """

    raw = (base_url or "").strip()
    parts = urlsplit(raw)
    if parts.scheme not in ("http", "https"):
        raise _invalid_base_url(
            "base_url must use https (http only for allowlisted hosts)"
        )
    host = parts.hostname
    if not host:
        raise _invalid_base_url("base_url must contain a host")
    if parts.query or parts.fragment:
        raise _invalid_base_url("base_url must not contain a query or fragment")
    if parts.username or parts.password:
        raise _invalid_base_url("base_url must not embed credentials")
    try:
        port = parts.port or (443 if parts.scheme == "https" else 80)
    except ValueError as exc:
        raise _invalid_base_url("base_url has an invalid port") from exc

    allowlist = parse_egress_allowlist(settings.gateway_egress_allowlist)
    allowed = _host_allowed(host, port, allowlist)
    if parts.scheme == "http" and not allowed:
        raise _invalid_base_url(
            "plain http is only allowed for explicitly allowlisted hosts"
        )

    addresses = _resolve_addresses(host, port)
    forbidden: list[str] = []
    for candidate in addresses:
        parsed = ipaddress.ip_address(candidate)
        if parsed in _METADATA_ADDRESSES:
            raise _invalid_base_url("base_url must not target a metadata address")
        if _is_forbidden_address(parsed):
            forbidden.append(candidate)
    if forbidden and not allowed:
        raise _invalid_base_url(
            "base_url host resolves to a non-public address"
        )

    return EgressTarget(
        scheme=parts.scheme,
        host=host,
        port=port,
        address=forbidden[0] if (allowed and forbidden) else addresses[0],
        base_url=raw.rstrip("/"),
    )


def validate_base_url(base_url: str, settings: Settings) -> str:
    """Validate scheme, allowlist membership and resolved addresses."""

    return resolve_egress(base_url, settings).base_url

def _override_mismatch(message: str) -> DomainError:
    return DomainError(
        status_code=422,
        reason_code="override_mismatch",
        message=message,
        reasons=[
            {
                "check": "snapshot",
                "decision": "deny",
                "reason_code": "override_mismatch",
                "message": message,
            }
        ],
    )




class PinnedTransport(httpx.BaseTransport):
    """Connect to one validated IP while keeping the configured name.

    httpx/httpcore would otherwise resolve the host again right before
    connecting, which reopens the rebinding window. This transport rewrites the
    connection target to the pinned address, sets the original ``Host`` header
    and supplies the original hostname as TLS SNI so certificate validation is
    still performed against the configured name.
    """

    def __init__(self, target: EgressTarget) -> None:
        self._target = target
        self._pool = httpx.HTTPTransport(retries=0)

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        host = self._target.host
        default_port = 443 if self._target.scheme == "https" else 80
        host_header = host if self._target.port == default_port else (
            f"{host}:{self._target.port}"
        )
        headers = request.headers.copy()
        headers["Host"] = host_header
        extensions = dict(request.extensions)
        if self._target.scheme == "https":
            extensions["sni_hostname"] = host
        rewritten = request.url.copy_with(host=self._target.address)
        pinned = httpx.Request(
            request.method,
            rewritten,
            headers=headers,
            content=request.read(),
            extensions=extensions,
        )
        return self._pool.handle_request(pinned)

    def close(self) -> None:
        self._pool.close()


def _http_client(
    target: EgressTarget,
    *,
    timeout: float,
    transport: httpx.BaseTransport | None,
    proxy_url: str | None = None,
) -> httpx.Client:
    """Build a client that reaches ``target`` only via validated paths.

    A test double ``transport`` wins; otherwise ``proxy_url`` routes the call
    through the configured HTTP proxy (the proxy resolves the provider name on
    its side); otherwise the client pins the validated address itself.
    """

    if transport is not None:
        return httpx.Client(
            timeout=httpx.Timeout(timeout),
            transport=transport,
            follow_redirects=False,
            trust_env=False,
        )
    if proxy_url:
        return httpx.Client(
            timeout=httpx.Timeout(timeout),
            proxy=proxy_url,
            follow_redirects=False,
            trust_env=False,
        )
    return httpx.Client(
        timeout=httpx.Timeout(timeout),
        transport=PinnedTransport(target),
        follow_redirects=False,
        trust_env=False,
    )


def _invalid_base_url(message: str) -> DomainError:
    return DomainError(
        status_code=422,
        reason_code="invalid_base_url",
        message=message,
        reasons=[
            {
                "check": "egress",
                "decision": "deny",
                "reason_code": "invalid_base_url",
                "message": message,
            }
        ],
    )


def _invalid_egress_proxy(message: str) -> DomainError:
    return DomainError(
        status_code=422,
        reason_code="invalid_egress_proxy",
        message=message,
        reasons=[
            {
                "check": "egress",
                "decision": "deny",
                "reason_code": "invalid_egress_proxy",
                "message": message,
            }
        ],
    )


def parse_egress_proxy(raw: str) -> str | None:
    """Parse ``GATEWAY_EGRESS_PROXY``; empty means direct egress.

    Only a plain ``http``/``https`` proxy URL without credentials is accepted;
    the proxy is expected to resolve provider names on its side. The returned
    value is normalized (lowercase scheme/host, no path). The value itself is
    not a secret, but it is never echoed in error messages or logs.
    """

    value = (raw or "").strip()
    if not value:
        return None
    parts = urlsplit(value)
    problem = ""
    port: int | None = None
    if parts.scheme not in ("http", "https"):
        problem = "proxy URL must use http or https"
    elif not parts.hostname:
        problem = "proxy URL must contain a host"
    elif parts.username or parts.password:
        problem = "proxy URL must not embed credentials"
    else:
        try:
            port = parts.port
        except ValueError:
            problem = "proxy URL has an invalid port"
        else:
            if port is not None and not 1 <= port <= 65535:
                problem = "proxy URL has an invalid port"
    if problem:
        raise _invalid_egress_proxy(problem)
    host = parts.hostname.lower()
    netloc = host if port is None else f"{host}:{port}"
    return urlunsplit((parts.scheme.lower(), netloc, "", "", ""))


# --- Rate limiting ---------------------------------------------------------


class SlidingWindowLimiter:
    """Small in-process limiter for the provider test endpoint."""

    def __init__(self, max_events: int, window_seconds: float) -> None:
        self.max_events = max_events
        self.window_seconds = window_seconds
        self._events: dict[str, deque[float]] = {}
        self._lock = threading.Lock()

    def allow(self, key: str) -> bool:
        now = time.monotonic()
        with self._lock:
            bucket = self._events.setdefault(key, deque())
            cutoff = now - self.window_seconds
            while bucket and bucket[0] < cutoff:
                bucket.popleft()
            if len(bucket) >= self.max_events:
                return False
            bucket.append(now)
            return True


# --- Helpers ---------------------------------------------------------------


def _thinking_tokens(prompt_text: str, settings: Settings) -> int:
    divisor = max(1, settings.gateway_prompt_chars_per_token)
    return max(1, (len(prompt_text) + divisor - 1) // divisor)


def cost_is_known(config: ModelConfig) -> bool:
    """A price is known only when both input and output rates are configured."""

    return (
        config.cost_input_per_1k is not None
        and config.cost_output_per_1k is not None
    )


def _reserve_amount(
    *,
    prompt_text: str,
    config: ModelConfig,
    max_tokens: int,
    settings: Settings,
    estimated_input: int = 0,
) -> Decimal | None:
    if not cost_is_known(config):
        return None
    prompt_tokens = Decimal(max(estimated_input, _thinking_tokens(prompt_text, settings)))
    cost_in = Decimal(config.cost_input_per_1k)
    cost_out = Decimal(config.cost_output_per_1k)
    amount = (prompt_tokens / Decimal(1000)) * cost_in + (
        Decimal(max_tokens) / Decimal(1000)
    ) * cost_out
    return amount.quantize(Decimal("0.000001"))


def _actual_cost(
    *,
    prompt_tokens: int | None,
    completion_tokens: int | None,
    config: ModelConfig,
) -> Decimal | None:
    if prompt_tokens is None or completion_tokens is None:
        return None
    if not cost_is_known(config):
        return None
    cost_in = Decimal(config.cost_input_per_1k)
    cost_out = Decimal(config.cost_output_per_1k)
    amount = (
        Decimal(prompt_tokens) / Decimal(1000) * cost_in
        + Decimal(completion_tokens) / Decimal(1000) * cost_out
    )
    return amount.quantize(Decimal("0.000001"))


def _request_headers(provider: ModelProvider, settings: Settings) -> dict[str, str]:
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    if provider.api_key_encrypted:
        if not settings.app_secret_key:
            raise SecretCipherError("APP_SECRET_KEY is not configured")
        plaintext = decrypt_secret_any(settings, provider.api_key_encrypted)
        if provider.kind == "anthropic_messages":
            headers.update({"x-api-key": plaintext, "anthropic-version": "2023-06-01"})
        else:
            headers["Authorization"] = f"Bearer {plaintext}"
    return headers


def _find_budgets(
    db: Session, project_id: uuid.UUID | None
) -> list[ModelBudget]:
    """Installation first, then project: the consistent lock order."""

    budgets: list[ModelBudget] = []
    installation = db.execute(
        select(ModelBudget).where(
            ModelBudget.scope == "installation",
            ModelBudget.scope_id.is_(None),
            ModelBudget.period == "monthly",
        )
    ).scalar_one_or_none()
    if installation is not None:
        budgets.append(installation)
    if project_id is not None:
        project_budget = db.execute(
            select(ModelBudget).where(
                ModelBudget.scope == "project",
                ModelBudget.scope_id == project_id,
                ModelBudget.period == "monthly",
            )
        ).scalar_one_or_none()
        if project_budget is not None:
            budgets.append(project_budget)
    return budgets


@dataclass
class _Reservation:
    budget_id: uuid.UUID | None
    amount: Decimal
    scope: str | None = None
    currency: str | None = None
    period: str | None = None


class BudgetError(Exception):
    """Internal budget rejection carrying the offending scope and currency."""

    def __init__(self, reason: str, *, scope: str | None = None) -> None:
        super().__init__(reason)
        self.reason = reason
        self.scope = scope


def _short_lived_session(db: Session) -> Session:
    """Open an independent session for a short, self-committed transaction.

    Budget reservation and settlement must not ride on the caller's transaction:
    the caller may be a worker holding an open job transaction (C1), and the
    provider call between reserve and settle must never hold a ``model_budget``
    row lock. The new session takes its own connection from the same engine and
    is closed by its context manager (rolling back anything uncommitted).
    """

    bind = db.get_bind()
    if isinstance(bind, Connection):
        bind = bind.engine
    return Session(bind=bind, expire_on_commit=False)


def _reserve_budgets(
    db: Session,
    *,
    project_id: uuid.UUID | None,
    reserve: Decimal,
    currency: str,
) -> list[_Reservation]:
    """Reserve ``reserve`` against every applicable budget, atomically.

    Both the installation and the project budget are charged; a project budget
    is not a replacement for the installation ceiling. Rows are locked in a
    stable order (installation then project by id) so concurrent runs cannot
    deadlock. If either budget would be exceeded, or if a budget's currency
    differs from the run's currency, nothing is charged.

    The reserve is written straight into ``spent_amount`` so it survives a
    crash: if the process dies between reservation and settlement the money
    stays spent. This is deliberately conservative — a crash can over-report
    spend, but it can never overspend the limit.
    """

    with _short_lived_session(db) as budget_db:
        budgets = _find_budgets(budget_db, project_id)
        if not budgets:
            return []
        order = {"installation": 0, "project": 1}
        budgets.sort(key=lambda b: (order.get(b.scope, 9), str(b.id)))
        locked: list[ModelBudget] = []
        for budget in budgets:
            row = budget_db.execute(
                select(ModelBudget)
                .where(ModelBudget.id == budget.id)
                # The discovery query populated the identity map before the lock.
                # Another transaction may have reserved the balance meanwhile.
                .execution_options(populate_existing=True)
                .with_for_update()
            ).scalar_one()
            if row.currency != currency:
                raise BudgetError("currency_mismatch", scope=row.scope)
            if row.spent_amount + reserve > row.limit_amount:
                raise BudgetError("budget_exceeded", scope=row.scope)
            locked.append(row)
        reservations = [
            _Reservation(
                budget_id=row.id,
                amount=reserve,
                scope=row.scope,
                currency=row.currency,
                period=row.period,
            )
            for row in locked
        ]
        for row in locked:
            row.spent_amount = row.spent_amount + reserve
        budget_db.commit()
        return reservations


def _reserve_budget(
    db: Session,
    *,
    project_id: uuid.UUID | None,
    reserve: Decimal,
    currency: str = "USD",
) -> tuple[bool, _Reservation]:
    """Compatibility wrapper over :func:`_reserve_budgets`.

    Kept for callers/tests that reserved a single amount before project
    budgets were also charged; new code should use ``_reserve_budgets``.
    """

    try:
        reservations = _reserve_budgets(
            db, project_id=project_id, reserve=reserve, currency=currency
        )
    except BudgetError:
        return False, _Reservation(budget_id=None, amount=reserve)
    if not reservations:
        return True, _Reservation(budget_id=None, amount=Decimal("0"))
    return True, reservations[0]


def _record_run(
    db: Session,
    run: ModelRun,
    *,
    reservations: list[_Reservation] | None = None,
    actual: Decimal | None = None,
    diagnostics: dict | None = None,
) -> ModelRun:
    """Persist a ``model_run`` and settle its budget in one short transaction.

    This is the reconciliation step that brackets the provider call from above:
    the run row and the budget adjustment commit together after the provider has
    answered. On provider failure ``actual`` is ``None``, so the full reservation
    is released; on success the reserve is replaced by the actual cost. A crash
    before this runs leaves the reserve in ``spent_amount`` (see
    :func:`_reserve_budget`), so the next limit check counts it.
    """

    with _short_lived_session(db) as journal:
        for reservation in reservations or []:
            if reservation.budget_id is None:
                continue
            budget = journal.execute(
                select(ModelBudget)
                .where(ModelBudget.id == reservation.budget_id)
                .with_for_update()
            ).scalar_one_or_none()
            if budget is not None:
                spent = budget.spent_amount - reservation.amount
                if actual is not None:
                    spent += actual
                if spent < 0:
                    spent = Decimal("0")
                budget.spent_amount = spent
        journal.add(run)
        if diagnostics is not None:
            from app.services.audit import record_audit
            record_audit(journal, action="model.output.resolve", result="allow",
                         target_type="model_run", target_id=str(run.id),
                         details=diagnostics)
        journal.commit()
    return run


def _digest_image_url(url: str) -> str:
    """Keep a data URL's prefix and replace its base64 payload by a digest.

    The digest is taken over the decoded bytes, so the fingerprint stays
    stable and cheap no matter how large the image is. A payload that fails
    to decode never crashes the fingerprint: the raw payload text is hashed
    instead, which keeps the ``sha256:<hex>`` shape, stays stable for the
    same input and still separates that input from every other image.
    """

    prefix, separator, payload = url.partition(";base64,")
    try:
        decoded = base64.b64decode(payload, validate=True)
    except ValueError:
        decoded = payload.encode("utf-8")
    return f"{prefix}{separator}sha256:{hashlib.sha256(decoded).hexdigest()}"


def _digest_content_parts(parts):
    """Digest base64 payloads of structured ``image_url`` parts only."""

    digested = []
    for part in parts:
        if isinstance(part, dict) and part.get("type") == "image_url":
            image_url = part.get("image_url")
            if isinstance(image_url, dict) and isinstance(image_url.get("url"), str):
                url = image_url["url"]
                if url.startswith("data:") and ";base64," in url:
                    part = {**part, "image_url": {**image_url,
                                                  "url": _digest_image_url(url)}}
        digested.append(part)
    return digested


def _digest_data_urls(messages):
    """Copy of ``messages`` where structured image parts carry digests.

    Only content *lists* are inspected: a part of the form ``{"type":
    "image_url", "image_url": {"url": ...}}`` whose url is a base64 data URL
    keeps its mime prefix while the payload becomes ``sha256:<hex>``. Every
    plain string — a string ``content``, message bodies, text parts, tool
    messages, system prompts — is returned untouched, so a text that merely
    contains ``data:...;base64,...`` keeps the fingerprint of its raw bytes
    (UX-CHAT-02 E1, CR-04).
    """

    if not isinstance(messages, list):
        return messages
    normalized = []
    for message in messages:
        if isinstance(message, dict) and isinstance(message.get("content"), list):
            message = {**message,
                       "content": _digest_content_parts(message["content"])}
        normalized.append(message)
    return normalized


def prompt_fingerprint(messages: list[dict]) -> str:
    serialized = json.dumps(
        _digest_data_urls(messages), sort_keys=True, ensure_ascii=False
    )
    return hashlib.sha256(serialized.encode("utf-8")).hexdigest()


def active_revision(
    db: Session, colleague_id: uuid.UUID
) -> ColleagueRevision | None:
    return db.execute(
        select(ColleagueRevision)
        .where(ColleagueRevision.colleague_id == colleague_id)
        .order_by(ColleagueRevision.revision_number.desc())
        .limit(1)
    ).scalar_one_or_none()


def next_revision_number(db: Session, colleague_id: uuid.UUID) -> int:
    revision = active_revision(db, colleague_id)
    return 1 if revision is None else revision.revision_number + 1


# --- Test connection -------------------------------------------------------

_ERROR_LABELS = (
    "Unknown Model",
    "Invalid API key",
    "Model not found",
    "Rate limit exceeded",
    "Insufficient quota",
    "Insufficient balance",
    "Permission denied",
)
_ERROR_SLUGS = {label.lower().replace(" ", "_"): label for label in _ERROR_LABELS}
_ERROR_CODES = {"1211": "Unknown Model", "1113": "Insufficient balance"}


def _extract_error_detail(response: httpx.Response) -> str | None:
    """Return local labels only. Provider bodies may echo authorization or prompts.

    A label comes from a white-listed phrase in ``message``, from a ``code``/
    ``type`` spelled like one (``insufficient_quota``) or from a Z.AI numeric
    code (``1211``, ``1113``). Nothing else of the body is ever returned.
    """
    try:
        body = response.json()
    except ValueError:
        return None
    if not isinstance(body, dict):
        return None
    error = body.get("error", body)
    if not isinstance(error, dict):
        return None
    for field in ("code", "type"):
        value = error.get(field)
        if isinstance(value, int) and not isinstance(value, bool):
            value = str(value)
        if isinstance(value, str):
            label = _ERROR_CODES.get(value) or _ERROR_SLUGS.get(
                value.strip().lower().replace("-", "_")
            )
            if label:
                return label
    message = error.get("message")
    if isinstance(message, str):
        lowered = message.lower()
        for phrase in _ERROR_LABELS:
            if phrase.lower() in lowered:
                return phrase
    return None


def _catalog_items(body) -> list | None:
    """Entries of a ``/models`` answer: ``data`` (OpenAI-compatible) or ``models`` (codex)."""
    if not isinstance(body, dict):
        return None
    for key in ("data", "models"):
        if isinstance(body.get(key), list):
            return body[key]
    return None


def _catalog_id(entry) -> str | None:
    """The provider's exact model identifier: ``id`` (OpenAI-compatible) or ``slug`` (codex)."""
    if not isinstance(entry, dict):
        return None
    for key in ("id", "slug"):
        value = entry.get(key)
        if isinstance(value, str) and 0 < len(value.strip()) <= 255:
            return value.strip()
    return None


_CONTEXT_KEYS = ("context_length", "context_window", "max_context_window")


def _declared_context(entry) -> int | None:
    """The largest context size a catalog entry reports, or ``None`` if it reports none."""
    if not isinstance(entry, dict):
        return None
    sizes = [entry[k] for k in _CONTEXT_KEYS if type(entry.get(k)) is int and 0 < entry[k] <= 2_000_000]
    return max(sizes, default=None)


def catalog_limits(entry):
    limits = {}
    for key, names in (("runtime_context", (*_CONTEXT_KEYS, "n_ctx")),
                       ("reported_output", ("max_output_tokens", "max_completion_tokens"))):
        values = [obj[k] for obj in (entry, entry.get("meta"), entry.get("default_generation_settings"))
                  if isinstance(obj, dict) for k in names
                  if type(obj.get(k)) is int and 0 < obj[k] <= 2_000_000]
        if values:
            limits[key] = min(values)
    return limits


def context_limit(config):
    return min(v for v in (config.context_window, config.context_window_declared,
                           getattr(config, "runtime_context", None)) if v)


_CATALOG_STATUS_ERRORS = {
    401: "auth_failed",
    403: "access_denied",
    404: "free_check_unavailable",
    405: "free_check_unavailable",
    501: "free_check_unavailable",
    429: "rate_limited",
}


def transport_reason(exc):
    if isinstance(exc, httpx.ProxyError):
        return "proxy_error"
    if isinstance(exc, httpx.ConnectTimeout):
        return "connect_timeout"
    if isinstance(exc, httpx.ReadTimeout):
        return "read_timeout"
    if isinstance(exc, httpx.ConnectError):
        import ssl
        cause = exc
        for _ in range(6):
            if isinstance(cause, ssl.SSLError):
                return "tls_error"
            if isinstance(cause, socket.gaierror):
                return "dns_error"
            cause = cause.__cause__ or cause.__context__
            if cause is None:
                break
        return "connection_failed"
    return "provider_error"


def test_connection(
    db: Session,
    *,
    settings: Settings,
    provider: ModelProvider,
    transport: httpx.BaseTransport | None = None,
) -> dict:
    """Check the connection and the authorization without generating anything.

    Exactly one ``GET {base_url}/models`` with the provider's usual headers: no
    model is picked and no chat request is sent (§6.4), so the check spends no
    tokens. A provider without the catalog endpoint answers
    ``free_check_unavailable``: a valid answer that says this free check is not
    supported there, not a failed connection. Nothing from the provider body
    leaves this function except a label from the white list. ``db`` is kept
    for the callers' signature; the check reads nothing from it.
    """
    if provider.kind == plan_chat.KIND:
        plan_chat.deny("chatgpt_access", 403)
    target = resolve_egress(provider.base_url, settings)
    started = time.perf_counter()

    def done(
        ok: bool, code: str | None = None, detail: str | None = None,
        discovered: int | None = None,
    ) -> dict:
        return {
            "ok": ok,
            "method": "models_list",
            "latency_ms": round((time.perf_counter() - started) * 1000, 2),
            "error_code": code,
            "error_detail": detail,
            "models_discovered": discovered,
            "checked_at": utcnow().isoformat(),
        }

    try:
        headers = _request_headers(provider, settings)
        with _http_client(
            target,
            timeout=provider.timeout_seconds,
            transport=transport,
            proxy_url=parse_egress_proxy(settings.gateway_egress_proxy),
        ) as client:
            catalog = client.get(f"{target.base_url}/models", headers=headers)
        if catalog.status_code < 300:
            try:
                items = _catalog_items(catalog.json())
            except ValueError:
                items = None
            if items is None:
                return done(False, "invalid_response", _extract_error_detail(catalog))
            ids = list(dict.fromkeys(model for model in map(_catalog_id, items) if model))
            return done(True, discovered=len(ids))
        return done(
            False,
            _CATALOG_STATUS_ERRORS.get(catalog.status_code, f"http_{catalog.status_code}"),
            _extract_error_detail(catalog),
        )
    except httpx.TimeoutException as exc:
        return done(
            False, "connect_timeout" if isinstance(exc, httpx.ConnectTimeout) else "timeout"
        )
    except (httpx.HTTPError, SecretCipherError) as exc:
        return done(False, transport_reason(exc))


def refresh_provider_models(
    db: Session,
    *,
    settings: Settings,
    provider: ModelProvider,
    transport: httpx.BaseTransport | None = None,
) -> dict:
    """Fetch ``GET {base_url}/models`` and add unseen models to the catalog.

    Newly discovered ids become ``model_config`` rows that are always disabled
    (``is_enabled=False``): the owner reviews and enables them explicitly.
    Existing rows are never deleted and keep their enablement, prices and
    chosen context — even when their id is no longer reported by the provider.
    Manual settings survive refresh. A new model uses the smallest reported
    runtime window or the default when no limit was supplied. Both
    catalog shapes are read:
    ``data`` with ``id`` (OpenAI-compatible) and ``models`` with ``slug``
    (codex catalog, where entries not marked ``list`` are skipped). Nothing is
    committed here; the endpoint commits the catalog and the audit record in
    one transaction.
    """

    if provider.kind == plan_chat.KIND:
        plan_chat.deny("chatgpt_access", 403)
    target = resolve_egress(provider.base_url, settings)
    base_url = target.base_url
    proxy_url = parse_egress_proxy(settings.gateway_egress_proxy)
    started = time.perf_counter()
    try:
        headers = _request_headers(provider, settings)
        with _http_client(
            target,
            timeout=provider.timeout_seconds,
            transport=transport,
            proxy_url=proxy_url,
        ) as client:
            response = client.get(f"{base_url}/models", headers=headers)
        latency_ms = round((time.perf_counter() - started) * 1000, 2)
        if response.status_code >= 400:
            return {
                "ok": False,
                "latency_ms": latency_ms,
                "error_code": f"http_{response.status_code}",
                "error_detail": _extract_error_detail(response),
                "models_discovered": None,
                "created": 0,
            }
        try:
            body = response.json()
        except ValueError:
            body = None
        entries = _catalog_items(body)
        if entries is None:
            return {
                "ok": False,
                "latency_ms": latency_ms,
                "error_code": "invalid_response",
                "error_detail": None,
                "models_discovered": None,
                "created": 0,
            }
        # Only dict entries with a valid id/slug count; duplicates keep the
        # first occurrence and the response order. An empty list is a valid,
        # successful result.
        discovered: list[tuple[str, str, int | None, dict]] = []
        seen: set[str] = set()
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            if "visibility" in entry and entry["visibility"] != "list":
                continue
            model_id = _catalog_id(entry)
            if not model_id or model_id in seen:
                continue
            seen.add(model_id)
            name = entry.get("name") or entry.get("display_name")
            display_name = name.strip() if isinstance(name, str) and name.strip() else model_id
            discovered.append((model_id, display_name[:200], _declared_context(entry), catalog_limits(entry)))

        existing = {
            config.model_id: config
            for config in db.scalars(
                select(ModelConfig).where(ModelConfig.provider_id == provider.id)
            )
        }
        complete = (not body.get("has_more") and not body.get("next") and not body.get("next_page")
                    and not body.get("next_cursor") and body.get("total", len(entries)) == len(entries)
                    and all(_catalog_id(entry) for entry in entries))
        for key, row in existing.items():
            if complete or key in seen:
                row.catalog_present = key in seen
        created = 0
        for model_id, display_name, declared, limits in discovered:
            config = existing.get(model_id)
            if config is None:
                db.add(
                    ModelConfig(
                        id=uuid.uuid4(),
                        provider_id=provider.id,
                        model_id=model_id,
                        display_name=display_name,
                        capabilities={},
                        context_window=limits.get("runtime_context") or declared or DEFAULT_CONTEXT_WINDOW,
                        **limits,
                        catalog_present=True,
                        context_window_declared=declared,
                        is_default=False,
                        is_enabled=False,
                        cost_input_per_1k=None,
                        cost_output_per_1k=None,
                        currency="USD",
                    )
                )
                created += 1
            elif not config.manual_context and declared is not None and config.context_window_declared != declared:
                config.context_window_declared = declared
            if config:
                for key in ("reported_output", "runtime_context"):
                    setattr(config, key, limits.get(key))
        return {
            "ok": True,
            "latency_ms": latency_ms,
            "error_code": None,
            "error_detail": None,
            "models_discovered": len(discovered),
            "created": created,
        }
    except httpx.TimeoutException as exc:
        latency_ms = round((time.perf_counter() - started) * 1000, 2)
        return {
            "ok": False,
            "latency_ms": latency_ms,
            "error_code": (
                transport_reason(exc)
                if isinstance(exc, (httpx.ConnectTimeout, httpx.ReadTimeout))
                else "timeout"
            ),
            "error_detail": None,
            "models_discovered": None,
            "created": 0,
        }
    except (httpx.HTTPError, SecretCipherError) as exc:
        latency_ms = round((time.perf_counter() - started) * 1000, 2)
        return {
            "ok": False,
            "latency_ms": latency_ms,
            "error_code": transport_reason(exc),
            "error_detail": None,
            "models_discovered": None,
            "created": 0,
        }


def refresh_plan_models(
    db: Session,
    *,
    settings: Settings,
    provider: ModelProvider,
    plan,
    save: bool = True,
) -> dict:
    """Refresh a plan provider's catalog from the owner's ChatGPT account.

    The catalog comes from the codex models endpoint through
    ``plan_chat.discover``; the plan's own account binding supplies the access
    token. Newly discovered models are added disabled and unpriced, existing
    rows keep their enablement, choice and prices. ``context_window_declared``
    is taken from the catalog metadata when the catalog reports it.
    """

    started = time.perf_counter()
    try:
        saved = chat_oauth.unseal(settings, plan.credentials) if plan.credentials else {}
    except DomainError:
        saved = {}
    if not plan.consent_at or not saved.get("access_token"):
        return {
            "ok": False,
            "latency_ms": round((time.perf_counter() - started) * 1000, 2),
            "error_code": "chatgpt_not_connected",
            "error_detail": None,
            "models_discovered": None,
            "created": 0,
        }
    try:
        # Caller holds the account row lock. Renew only on an explicit catalog request.
        if "expires" in saved and (saved.get("expires") or 0) < time.time() + 60:
            if not saved.get("refresh_token"):
                chat_oauth.deny("chatgpt_not_connected")
            with plan_chat.auth_client(settings) as client:
                saved = chat_oauth.refresh(client, saved)
            plan.credentials = chat_oauth.seal(settings, saved)
        catalog, meta = plan_chat.discover(settings, saved["access_token"], with_meta=True)
    except DomainError as exc:
        if exc.reason_code == "chatgpt_revoked":
            plan.consent_at = None
            plan.credentials = None
        return {
            "ok": False,
            "latency_ms": round((time.perf_counter() - started) * 1000, 2),
            "error_code": exc.reason_code,
            "error_detail": None,
            "models_discovered": None,
            "created": 0,
        }
    except httpx.TimeoutException as exc:
        return {
            "ok": False,
            "latency_ms": round((time.perf_counter() - started) * 1000, 2),
            "error_code": transport_reason(exc) if isinstance(exc, (httpx.ConnectTimeout, httpx.ReadTimeout)) else "timeout",
            "error_detail": None,
            "models_discovered": None,
            "created": 0,
        }
    except httpx.HTTPError as exc:
        return {
            "ok": False,
            "latency_ms": round((time.perf_counter() - started) * 1000, 2),
            "error_code": transport_reason(exc),
            "error_detail": None,
            "models_discovered": None,
            "created": 0,
        }

    if not save:
        return {"ok": True, "models_discovered": len(catalog), "created": 0,
                "latency_ms": round((time.perf_counter() - started) * 1000, 2),
                "error_code": None, "error_detail": None}
    existing = {
        config.model_id: config
        for config in db.scalars(
            select(ModelConfig).where(ModelConfig.provider_id == provider.id)
        )
    }
    created = 0
    for key, row in existing.items():
        if getattr(meta, "complete", False) or key in meta:
            row.catalog_present = key in meta
    for slug, entry in meta.items():
        limits = getattr(meta, "limits", {}).get(slug, {})
        declared = entry.get("context_window_declared")
        config = existing.get(slug)
        if config is None:
            db.add(
                ModelConfig(
                    id=uuid.uuid4(),
                    provider_id=provider.id,
                    model_id=slug,
                    display_name=entry.get("display_name") or slug,
                    capabilities=getattr(meta, "features", {}).get(slug, {}),
                    catalog_present=True,
                    context_window=limits.get("runtime_context") or declared or DEFAULT_CONTEXT_WINDOW,
                    **limits,
                    context_window_declared=declared,
                    is_default=False,
                    is_enabled=False,
                    cost_input_per_1k=None,
                    cost_output_per_1k=None,
                    currency="USD",
                )
            )
            created += 1
        elif not config.manual_context and declared is not None and config.context_window_declared != declared:
            config.context_window_declared = declared
        if config:
            for key in ("reported_output", "runtime_context"):
                setattr(config, key, limits.get(key))
    return {
        "ok": True,
        "latency_ms": round((time.perf_counter() - started) * 1000, 2),
        "error_code": None,
        "error_detail": None,
        "models_discovered": len(catalog),
        "created": created,
    }


# --- Limits ----------------------------------------------------------------

DEFAULT_CONTEXT_WINDOW = 8192


def request_output_limit(
    config: ModelConfig,
    provider: ModelProvider,
    settings: Settings,
    messages: list[dict],
    tools: list[dict] | None = None,
    revision_limit: int | None = None,
    pinned_context: int | None = None,
) -> output_limits.OutputLimit:
    """The answer allowance of one request from its own input (LLM-01 §3).

    Single source for execution and diagnostics: the estimate of the assembled
    input, the window remainder and every known technical ceiling of this
    connection/model pair. ``allowed_output is None`` means the route chooses
    its own valid volume and the parameter must be omitted.
    """

    caps = output_limits.caps_from(
        provider_limit=provider.max_output_tokens,
        model_reported=getattr(config, "reported_output", None),
        model_manual=config.max_output_tokens,
        revision_limit=revision_limit,
    )
    return output_limits.compute_output_limit(
        kind=provider.kind,
        messages=messages,
        tools=tools,
        context_window=min(context_limit(config), pinned_context or context_limit(config)),
        caps=caps,
        chars_per_token=settings.gateway_prompt_chars_per_token,
        safety_ratio=settings.gateway_token_safety_ratio,
        safety_extra=settings.gateway_token_safety_tokens,
    )


_LIMIT_ERROR_MESSAGES = {
    "input_does_not_fit": "the mandatory input does not fit the model context window",
    "output_below_protocol_minimum": "the remaining room is narrower than the protocol allows for an answer",
    "limit_data_unavailable": "the answer ceiling is unknown and this protocol requires an explicit limit",
}


def assembly_reserve(
    config: ModelConfig,
    provider: ModelProvider,
    settings: Settings,
    revision_limit: int | None = None,
) -> int:
    """Minimal working answer reserve of the input assembly (LLM-01 §3.2).

    The context builder keeps only the configured floor, capped by the model's
    available output ceiling when one is confirmed — the passport maximum is
    never reserved just in case. The real allowance of every step is computed
    later from that step's own input.
    """

    floor = max(0, int(settings.colleague_context_reserve_tokens))
    caps = output_limits.caps_from(
        provider_limit=provider.max_output_tokens,
        model_reported=getattr(config, "reported_output", None),
        model_manual=config.max_output_tokens,
        revision_limit=revision_limit,
    )
    ceiling = min((cap.value for cap in caps), default=None)
    window = context_limit(config)
    bound = window if ceiling is None else min(ceiling, window)
    return max(0, min(floor, bound))


def limits_dict(
    config: ModelConfig,
    provider: ModelProvider,
    revision: ColleagueRevision | None,
    settings: Settings,
) -> dict:
    """The context and answer limits of a request as plain numbers (§8).

    ``declared`` is the maximum the provider or the owner stated and stays
    ``None`` when nobody did (it is never replaced by a default); ``chosen`` is
    the configured window. The reported model maximum caps the window and
    ``limited_by`` names which of the two binds; the reserve is kept for the
    answer. ``max_output`` lists every ceiling with the one that applies. No
    prompt or answer text takes part.
    """
    chosen = config.context_window
    context = context_limit(config)
    colleague = revision.max_tokens if revision is not None else None
    caps = output_limits.caps_from(
        provider_limit=provider.max_output_tokens, model_manual=config.max_output_tokens,
        model_reported=getattr(config, "reported_output", None), revision_limit=colleague,
    )
    output = min(context, *(cap.value for cap in caps)) if caps else None
    reserve = assembly_reserve(config, provider, settings, colleague)
    return {
        "declared": config.context_window_declared,
        "chosen": chosen,
        "system_limit": None,
        "reserve_floor": settings.colleague_context_reserve_tokens,
        "reserve": reserve,
        "effective_context": context,
        "effective_prompt": max(0, context - reserve),
        "limited_by": "model" if chosen == context else "declared",
        "max_output": {
            "model": config.max_output_tokens,
            "provider": provider.max_output_tokens,
            "colleague": colleague,
            "effective": output,
        },
    }


# --- Model check (§7, №10) -------------------------------------------------

CHECK_MAX_TOKENS = 128
CHECK_PLAN_MAX_CHARS = 256
CHECK_MESSAGES = [{"role": "user", "content": "ping"}]
CHECK_PLAN_MESSAGES = [
    {"role": "system", "content": "Reply with OK only."},
    {"role": "user", "content": "Reply OK"},
]
_LIMIT_REASONS = frozenset({"length", "max_tokens", "max_output_tokens"})
_QUOTA_LABELS = frozenset({"Insufficient quota", "Insufficient balance"})
_PLAN_CHECK_CODES = {
    "chatgpt_auth": "access_denied",
    "chatgpt_quota": "quota_exceeded",
    "chatgpt_rate_limited": "rate_limited",
    "chatgpt_malformed": "incompatible_format",
    "chatgpt_incomplete": "chatgpt_incomplete",
    "chatgpt_limit": "output_limit",
    "chatgpt_refused": "empty_response",
    "chatgpt_tool_call": "empty_response",
}


def _answer_error(kind: str, response: httpx.Response) -> str | None:
    """Why a chat-ping answer carries no text, or ``None`` when it does.

    An answer cut by the output limit (``finish_reason`` ``length``/
    ``max_tokens``) is told apart from an empty answer with a normal stop and
    from a body that is not an answer of the provider's protocol at all.
    """
    try:
        body = response.json()
    except ValueError:
        return "incompatible_format"
    answer = model_protocol.read_answer(kind, body) if isinstance(body, dict) else None
    if answer is None:
        return "incompatible_format"
    text, finish = answer
    if text.strip():
        return None
    return "limit_exhausted" if finish in _LIMIT_REASONS else "empty_response"


def _check_plan(
    db: Session,
    settings: Settings,
    provider: ModelProvider,
    config: ModelConfig,
    transport: httpx.BaseTransport | None,
) -> tuple[str | None, str | None]:
    """``(error_code, error_detail)`` of one short turn through the owner's plan binding.

    A binding without consent or credentials is refused before any request is
    made. The plan stream reports its own ``chatgpt_*`` reasons; they are
    translated into the labels of the protocol check.
    """
    plan = db.get(plan_chat.ChatPlan, provider.id)
    if plan is None or not plan.consent_at or not plan.credentials:
        return "chatgpt_not_connected", None
    metrics: dict = {}
    try:
        token = plan_chat.chat_session.lookup(settings, plan, "access")
        with _http_client(
            resolve_egress(provider.base_url, settings),
            timeout=provider.timeout_seconds,
            transport=transport,
            proxy_url=plan_chat.proxy(settings),
        ) as client:
            plan_chat.request_text(
                client, token, config.model_id, CHECK_PLAN_MESSAGES, CHECK_PLAN_MAX_CHARS,
                metrics=metrics, session_id=plan_chat.plan_session_id(plan),
                empty="empty_response",
            )
    except DomainError as exc:
        code = _PLAN_CHECK_CODES.get(exc.reason_code, exc.reason_code)
        status = metrics.get("http")
        if code == "chatgpt_provider_error" and type(status) is int:
            code = f"http_{status}"
        return code, None
    return None, None


def check_model_config(
    db: Session,
    *,
    settings: Settings,
    config: ModelConfig,
    transport: httpx.BaseTransport | None = None,
) -> dict:
    """Check one saved model configuration with a single short request.

    Exactly one request goes out and it is never repeated: one short message
    with an answer allowance of at most :data:`CHECK_MAX_TOKENS` tokens, lowered
    to what the saved limits allow. The answer text is discarded: the result
    says whether text came back and, if not, why (``error_code`` plus a label
    from the white list). Nothing of the exchange — text, reasoning, keys,
    headers — is logged or returned. A plan (account) model is asked through
    its binding and needs no provider call at all when that binding has no
    access (``chatgpt_not_connected``).
    """
    provider = db.get(ModelProvider, config.provider_id)
    started = time.perf_counter()
    result: dict = {
        "ok": False,
        "model_id": config.model_id,
        "provider_id": str(config.provider_id),
        "config_id": str(config.id),
        "checked_at": utcnow().isoformat(),
        "duration_ms": 0,
        "error_code": None,
        "error_detail": None,
    }

    def done(code: str | None, detail: str | None = None) -> dict:
        result.update(
            ok=code is None,
            duration_ms=int(round((time.perf_counter() - started) * 1000)),
            error_code=code,
            error_detail=detail,
        )
        return result

    try:
        if provider.kind == plan_chat.KIND:
            return done(*_check_plan(db, settings, provider, config, transport))
        target = resolve_egress(provider.base_url, settings)
        headers = _request_headers(provider, settings)
        check = request_output_limit(config, provider, settings, CHECK_MESSAGES,
                                     revision_limit=CHECK_MAX_TOKENS)
        if check.error:
            return done(check.error)
        payload = {
            "model": config.model_id,
            "messages": CHECK_MESSAGES,
            "max_tokens": check.allowed_output,
        }
        with _http_client(
            target,
            timeout=provider.timeout_seconds,
            transport=transport,
            proxy_url=parse_egress_proxy(settings.gateway_egress_proxy),
        ) as client:
            path, wire = model_protocol.encode(provider.kind, payload)
            response = client.post(target.base_url + path, json=wire, headers=headers)
        if response.status_code in (401, 403):
            return done("access_denied", _extract_error_detail(response))
        if response.status_code >= 400:
            detail = _extract_error_detail(response)
            if response.status_code == 429:
                return done("quota_exceeded" if detail in _QUOTA_LABELS else "rate_limited", detail)
            return done(f"http_{response.status_code}", detail)
        return done(_answer_error(provider.kind, response))
    except httpx.TimeoutException as exc:
        return done("connect_timeout" if isinstance(exc, httpx.ConnectTimeout) else "timeout")
    except (httpx.HTTPError, SecretCipherError) as exc:
        return done(transport_reason(exc))


# --- Complete --------------------------------------------------------------


def _new_run(
    *,
    colleague_id: uuid.UUID | None,
    project_id: uuid.UUID | None,
    purpose: str,
    provider_id: uuid.UUID,
    requested_model_id: str,
    actual_model_id: str,
    config_revision_id: uuid.UUID | None,
    prompt_tokens: int | None,
    completion_tokens: int | None,
    cost_amount: Decimal | None,
    currency: str | None,
    latency_ms: int | None,
    status: str,
    error_code: str | None,
    request_fingerprint: str | None,
    cost_unknown: bool = False,
    budget_period: str | None = None,
) -> ModelRun:
    return ModelRun(
        id=uuid.uuid4(),
        colleague_id=colleague_id,
        project_id=project_id,
        purpose=purpose,
        provider_id=provider_id,
        requested_model_id=requested_model_id,
        actual_model_id=actual_model_id,
        config_revision_id=config_revision_id,
        prompt_tokens=prompt_tokens,
        completion_tokens=completion_tokens,
        cost_amount=cost_amount,
        currency=currency,
        latency_ms=latency_ms,
        status=status,
        error_code=error_code,
        request_fingerprint=request_fingerprint,
        cost_unknown=cost_unknown,
        budget_period=budget_period,
    )


def complete(
    db: Session,
    *,
    settings: Settings,
    actor_id: uuid.UUID | None,
    colleague_id: uuid.UUID | None,
    project_id: uuid.UUID | None,
    purpose: str,
    messages: list[dict],
    model_config_id: uuid.UUID | None = None,
    temperature: float | None = None,
    max_tokens: int | None = None,
    tools: list[dict] | None = None,
    transport: httpx.BaseTransport | None = None,
    snapshot: dict | None = None,
    chat_run=None,
    before_dispatch=None,
    management_run_id: uuid.UUID | None = None,
) -> dict:
    """Run one chat completion and journal the outcome.

    Returns ``{"run": ModelRun, "content": str | None, "tool_calls": list}`` on
    success. On budget rejection raises ``budget_exceeded``; on provider failure
    raises ``model_unavailable``. In every case a ``model_run`` row is written.

    When ``snapshot`` is supplied (a colleague turn), every step is pinned to
    the configuration captured at run start. Explicit overrides that disagree
    with the snapshot are rejected (``override_mismatch``) and a config/provider
    disabled mid-run is ``config_disabled`` rather than silently substituted.

    Budget handling spans three steps so the slow provider call never holds a
    database lock: the reserve is committed in its own short transaction, the
    provider is called with no ``model_budget`` row locked, and the actual cost
    plus the ``model_run`` are committed in a second short transaction. Both the
    installation and project budgets are charged. The reserve is counted as
    spent immediately; if the process dies between reserve and settlement it
    stays spent (conservative — never overspend, at worst over-report).
    """

    revision: ColleagueRevision | None = None
    pinned = snapshot is not None
    if colleague_id is not None:
        colleague = db.get(Colleague, colleague_id, populate_existing=True)
        if colleague is None:
            raise DomainError(
                status_code=404, reason_code="not_found", message="colleague not found"
            )
        if colleague.kind != "internal":
            raise DomainError(
                status_code=409, reason_code="colleague_external",
                message="external colleague has no AppTrek model binding",
            )
        if colleague.status != "active":
            raise DomainError(
                status_code=409,
                reason_code="colleague_disabled",
                message="colleague is disabled",
            )
        if snapshot is not None:
            revision = db.get(
                ColleagueRevision, uuid.UUID(str(snapshot["revision_id"]))
            )
        else:
            revision = active_revision(db, colleague_id)
            if revision and revision.model_config_id and model_config_id and model_config_id != revision.model_config_id:
                assigned = db.get(ModelConfig, revision.model_config_id)
                if assigned and db.get(plan_chat.ChatPlan, assigned.provider_id):
                    plan_chat.deny("chatgpt_access", 403)
            if revision is None:
                raise DomainError(
                    status_code=409,
                    reason_code="no_active_revision",
                    message="colleague has no configuration revision",
                )

    if snapshot is not None:
        params = snapshot.get("params") or {}
        snapshot_config = uuid.UUID(str(snapshot["model_config_id"]))
        snapshot_provider = uuid.UUID(str(snapshot["provider_id"]))
        if model_config_id is not None and model_config_id != snapshot_config:
            raise _override_mismatch("model_config_id differs from the run snapshot")
        if (
            temperature is not None
            and float(temperature) != float(params.get("temperature", temperature))
        ):
            raise _override_mismatch("temperature differs from the run snapshot")
        if (
            max_tokens is not None
            and max_tokens != params.get("max_tokens", max_tokens)
        ):
            raise _override_mismatch("max_tokens differs from the run snapshot")
        model_config_id = snapshot_config
        temperature = float(params.get("temperature", 0.7))
        max_tokens = params.get("max_tokens") or None
    else:
        if revision is not None:
            model_config_id = model_config_id or revision.model_config_id
            if temperature is None:
                temperature = float(revision.temperature)
            if max_tokens is None:
                max_tokens = revision.max_tokens

    if model_config_id is None:
        raise DomainError(
            status_code=422,
            reason_code="invalid_model_config",
            message="a model config is required",
        )
    config = db.get(ModelConfig, model_config_id, populate_existing=pinned)
    if config is None:
        raise DomainError(
            status_code=422,
            reason_code="invalid_model_config",
            message="model config not found or disabled",
        )
    if not config.is_enabled:
        raise DomainError(
            status_code=409 if pinned else 422,
            reason_code="config_disabled" if pinned else "invalid_model_config",
            message="model config is disabled",
        )
    provider = db.get(ModelProvider, config.provider_id, populate_existing=pinned)
    if pinned and snapshot is not None:
        expected_provider = uuid.UUID(str(snapshot["provider_id"]))
        if provider is None or provider.id != expected_provider:
            raise DomainError(
                status_code=409,
                reason_code="config_disabled",
                message="the pinned model provider is unavailable",
            )
    if provider is None:
        raise DomainError(
            status_code=503,
            reason_code="model_unavailable",
            message="model provider is not available",
        )
    if not provider.is_enabled:
        raise DomainError(
            status_code=409 if pinned else 503,
            reason_code="config_disabled" if pinned else "model_unavailable",
            message="model provider is not available",
        )

    plan = None
    if provider.kind == plan_chat.KIND:
        if (not pinned or chat_run is None
                or purpose != "chat" or tools or chat_run.colleague_id != colleague_id
                or chat_run.project_id != project_id or config.model_id != chat_run.requested_model_id
                or provider.base_url != plan_chat.oauth.RESOURCE or provider.api_key_encrypted
                or not provider.unknown_cost_reserve or provider.unknown_cost_reserve <= 0):
            plan_chat.deny("chatgpt_access", 403)
        plan = plan_chat.authorize(db, settings, chat_run, provider.id)
        plan_chat.parser()
    target = resolve_egress(provider.base_url, settings)
    base_url = target.base_url
    proxy_url = plan_chat.proxy(settings) if plan else parse_egress_proxy(settings.gateway_egress_proxy)
    if temperature is None:
        temperature = 0.7
    limit = request_output_limit(
        config, provider, settings, messages, tools, revision_limit=max_tokens,
        pinned_context=params.get("context_window") if snapshot is not None else None,
    )
    if limit.error is not None:
        failed_run = _new_run(
            colleague_id=colleague_id,
            project_id=project_id,
            purpose=purpose,
            provider_id=provider.id,
            requested_model_id=config.model_id,
            actual_model_id="unknown",
            config_revision_id=revision.id if revision is not None else None,
            prompt_tokens=None,
            completion_tokens=None,
            cost_amount=None,
            currency=config.currency,
            latency_ms=None,
            status="blocked",
            error_code=limit.error,
            request_fingerprint=prompt_fingerprint(messages),
            budget_period="monthly",
        )
        failed_run.management_run_id = management_run_id
        _record_run(db, failed_run)
        if chat_run:
            observe(db, chat_run.id, "models", "limits", "blocked", project=project_id,
                    provider=provider.id, run=failed_run.id, code=limit.error)
        message = _LIMIT_ERROR_MESSAGES[limit.error]
        raise DomainError(
            status_code=422,
            reason_code=limit.error,
            message=message,
            reasons=[
                {
                    "check": "limits",
                    "decision": "deny",
                    "reason_code": limit.error,
                    "message": message,
                    "diagnostics": limit.diagnostics(),
                }
            ],
        )
    # None means the route picks its own valid volume; the wire parameter is
    # then omitted and the bill is reserved against the upper bound.
    max_tokens = limit.allowed_output
    billing_max_tokens = limit.billed_upper_bound
    assert billing_max_tokens is not None
    if chat_run:
        observe(db, chat_run.id, "models", "limits", "resolved", project=project_id,
                provider=provider.id, code=limit.source)

    prompt_text = json.dumps(messages, ensure_ascii=False, sort_keys=True)
    if tools:
        prompt_text += json.dumps(tools, ensure_ascii=False, sort_keys=True)
    fingerprint = prompt_fingerprint(messages)
    known_cost = not plan and cost_is_known(config)
    if known_cost:
        reserve = _reserve_amount(
            prompt_text=prompt_text,
            config=config,
            max_tokens=billing_max_tokens,
            estimated_input=limit.input_tokens + limit.safety_tokens,
            settings=settings,
        )
        assert reserve is not None
        cost_unknown = False
    else:
        if not provider.allow_unknown_cost:
            run = _new_run(
                colleague_id=colleague_id,
                project_id=project_id,
                purpose=purpose,
                provider_id=provider.id,
                requested_model_id=config.model_id,
                actual_model_id="unknown",
                config_revision_id=revision.id if revision is not None else None,
                prompt_tokens=None,
                completion_tokens=None,
                cost_amount=None,
                currency=config.currency,
                latency_ms=None,
                status="blocked",
                error_code="cost_unknown",
                request_fingerprint=fingerprint,
                cost_unknown=True,
                budget_period="monthly",
            )
            run.management_run_id = management_run_id
            _record_run(db, run)
            if chat_run:
                observe(db, chat_run.id, "models", "budget", "blocked", project=project_id,
                        provider=provider.id, run=run.id, code="cost_unknown")
            raise DomainError(
                status_code=409,
                reason_code="cost_unknown",
                message="the model price is unknown",
                reasons=[
                    {
                        "check": "budget",
                        "decision": "deny",
                        "reason_code": "cost_unknown",
                        "message": "configure a price or allow unknown-cost calls",
                    }
                ],
            )
        reserve = Decimal(str(provider.unknown_cost_reserve or 0))
        cost_unknown = True

    if before_dispatch is not None:
        before_dispatch()
    try:
        reservations = _reserve_budgets(
            db,
            project_id=project_id,
            reserve=reserve,
            currency=config.currency,
        )
    except BudgetError as exc:
        run = _new_run(
            colleague_id=colleague_id,
            project_id=project_id,
            purpose=purpose,
            provider_id=provider.id,
            requested_model_id=config.model_id,
            actual_model_id="unknown",
            config_revision_id=revision.id if revision is not None else None,
            prompt_tokens=None,
            completion_tokens=None,
            cost_amount=None,
            currency=config.currency,
            latency_ms=None,
            status="blocked",
            error_code=exc.reason,
            request_fingerprint=fingerprint,
            cost_unknown=cost_unknown,
            budget_period="monthly",
        )
        run.management_run_id = management_run_id
        _record_run(db, run)
        if chat_run:
            observe(db, chat_run.id, "models", "budget", "blocked", project=project_id,
                    provider=provider.id, run=run.id, code=exc.reason)
        reasons = [
            {
                "check": "budget",
                "decision": "deny",
                "reason_code": exc.reason,
                "message": "the model budget rejected the reservation",
            }
        ]
        if exc.scope is not None:
            reasons[0]["scope"] = exc.scope
        raise DomainError(
            status_code=409,
            reason_code=exc.reason,
            message="the model budget rejected the request",
            reasons=reasons,
        )

    payload = {
        "model": config.model_id,
        "messages": messages,
        "temperature": float(temperature),
    }
    if max_tokens is not None:
        payload["max_tokens"] = max_tokens
    if tools:
        payload["tools"] = tools
        payload["tool_choice"] = "auto"

    started = time.perf_counter()
    latency_ms: int | None = None
    status = "ok"
    error_code: str | None = None
    actual_model_id = "unknown"
    prompt_tokens: int | None = None
    completion_tokens: int | None = None
    content: str | None = None
    tool_calls: list[dict] | None = None

    metrics = {}
    def mark(stage, **kwargs):
        if chat_run is not None:
            observe(db, chat_run.id, "models", stage, project=project_id,
                    provider=provider.id, owner=plan.owner_id if plan else None, **kwargs)

    try:
        if plan:
            token = plan_chat.chat_session.lookup(settings, plan, "access")
            plan_chat.authorize(db, settings, chat_run, provider.id)
            with _http_client(target, timeout=provider.timeout_seconds, transport=transport,
                              proxy_url=proxy_url) as client:
                mark("dispatch", outcome="running")
                content = plan_chat.request_text(client, token, config.model_id, messages,
                                                 max_chars=plan_chat.MAX_RESPONSE_CHARS, metrics=metrics,
                                                 session_id=plan_chat.plan_session_id(plan, chat_run))
            actual_model_id = metrics.get("model", "unknown")
            prompt_tokens = metrics.get("input_tokens")
            completion_tokens = metrics.get("output_tokens")
            if completion_tokens is not None and completion_tokens > billing_max_tokens:
                plan_chat.deny("chatgpt_limit")
            latency_ms = int(round((time.perf_counter() - started) * 1000))
        else:
            headers = _request_headers(provider, settings)
            with _http_client(
                target,
                timeout=provider.timeout_seconds,
                transport=transport,
                proxy_url=proxy_url,
            ) as client:
                mark("dispatch", outcome="running")
                path, wire = model_protocol.encode(provider.kind, payload)
                response = client.post(base_url + path, json=wire, headers=headers)
            latency_ms = int(round((time.perf_counter() - started) * 1000))
            if response.status_code >= 400:
                status = "error"
                error_code = f"http_{response.status_code}"
            else:
                try:
                    raw = response.json()
                except ValueError:
                    raw = None
                answer = model_protocol.read_answer(provider.kind, raw) if isinstance(raw, dict) else None
                truncated = bool(answer and answer[1] in _LIMIT_REASONS)
                body = model_protocol.decode(provider.kind, response)
                if not isinstance(body, dict):
                    status = "error"
                    error_code = "invalid_response"
                else:
                    reported_model = body.get("model")
                    actual_model_id = (
                        reported_model
                        if isinstance(reported_model, str) and reported_model
                        else "unknown"
                    )
                    usage = body.get("usage") or {}
                    if isinstance(usage, dict):
                        if isinstance(usage.get("prompt_tokens"), int):
                            prompt_tokens = usage["prompt_tokens"]
                        if isinstance(usage.get("completion_tokens"), int):
                            completion_tokens = usage["completion_tokens"]
                    choices = body.get("choices")
                    if isinstance(choices, list) and choices:
                        message = choices[0].get("message") if isinstance(choices[0], dict) else None
                        if isinstance(message, dict):
                            if isinstance(message.get("content"), str):
                                content = message["content"]
                            raw_calls = message.get("tool_calls")
                            if isinstance(raw_calls, list):
                                tool_calls = [
                                    call for call in raw_calls if isinstance(call, dict)
                                ]
                    if not content and not tool_calls:
                        status = "error"
                        error_code = "empty_response" if answer else "invalid_response"
                if truncated:
                    status = "error"
                    error_code = "limit_exhausted"
    except (TypeError, ValueError, KeyError):
        latency_ms = int(round((time.perf_counter() - started) * 1000))
        status = "error"
        error_code = "invalid_response"
    except DomainError as exc:
        if not plan:
            raise
        latency_ms = int(round((time.perf_counter() - started) * 1000))
        status = "error"
        error_code = exc.reason_code
    except httpx.TimeoutException as exc:
        metrics["reason"] = transport_reason(exc)
        latency_ms = int(round((time.perf_counter() - started) * 1000))
        status = "timeout"
        error_code = "timeout"
    except (httpx.HTTPError, SecretCipherError) as exc:
        metrics["reason"] = transport_reason(exc)
        latency_ms = int(round((time.perf_counter() - started) * 1000))
        status = "error"
        error_code = "provider_error"

    cost_amount = (
        _actual_cost(
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            config=config,
        )
        if status == "ok" or error_code in ("limit_exhausted", "empty_response")
        else None
    )
    if status == "ok" and cost_amount is None:
        cost_unknown = True
    if status == "ok" and cost_amount is not None and reservations:
        if cost_amount > reservations[0].amount:
            error_code = "overage"

    run = _new_run(
        colleague_id=colleague_id,
        project_id=project_id,
        purpose=purpose,
        provider_id=provider.id,
        requested_model_id=config.model_id,
        actual_model_id=actual_model_id,
        config_revision_id=revision.id if revision is not None else None,
        prompt_tokens=prompt_tokens,
        completion_tokens=completion_tokens,
        cost_amount=cost_amount,
        currency=config.currency,
        latency_ms=latency_ms,
        status=status,
        error_code=error_code,
        request_fingerprint=fingerprint,
        cost_unknown=cost_unknown,
        budget_period="monthly",
    )
    if "first" in metrics:
        mark("first_fragment", outcome="ok", duration=int((metrics["first"] - started) * 1000))
    mark("provider_result", outcome=status, code=metrics.get("reason", error_code), duration=latency_ms,
         run=run.id, status=int(error_code[5:]) if error_code and error_code.startswith("http_")
         and error_code[5:].isdigit() else metrics.get("http"))
    settled = cost_amount
    if settled is None and (cost_unknown or error_code in ("limit_exhausted", "empty_response")) and reservations:
        # The price is unknown, so the conservative reserve stays charged.
        settled = reservations[0].amount
    if management_run_id is not None:
        run.management_run_id = management_run_id
        if status == "ok" and not tool_calls and content and content.strip():
            run.management_answer = content.strip()
    _record_run(
        db,
        run,
        reservations=reservations,
        actual=settled,
        diagnostics=limit.diagnostics(),
    )

    if status != "ok":
        raise DomainError(
            status_code=503,
            reason_code=error_code if plan else "model_unavailable",
            message="the model provider did not complete the request",
            reasons=[
                {
                    "check": "provider",
                    "decision": "deny",
                    "reason_code": error_code or "provider_error",
                    "message": "provider call failed; the run was recorded",
                    "run_id": str(run.id),
                }
            ],
        )

    return {"run": run, "content": content, "tool_calls": tool_calls, "limits": limit.diagnostics()}
