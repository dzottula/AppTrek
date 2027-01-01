"""Application settings loaded from environment variables."""

from functools import lru_cache

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Runtime configuration.

    Values come exclusively from process environment (and Compose). No secrets
    have built-in defaults; ``database_url`` must be provided explicitly.
    Secret fields are excluded from ``repr``/``str`` so that a diagnostic
    ``print(Settings())`` never discloses them.
    """

    model_config = SettingsConfigDict(env_file=None, extra="ignore")

    app_name: str = "AppTrek API"
    app_version: str = "0.1.0"
    app_env: str = "development"
    log_level: str = "INFO"
    database_url: str = Field(repr=False)

    # Shared bounds for project management. No provider-specific overrides.
    management_clarification_rounds: int = Field(default=1, gt=0)
    management_advisor_wait_minutes: int = Field(default=15, gt=0)
    management_plan_requests: int = Field(default=8, gt=0)
    management_chat_requests: int = Field(default=3, gt=0)
    management_batch_requests: int = Field(default=3, gt=0)
    management_permission_hours: int = Field(default=24, gt=0)
    management_batch_size: int = Field(default=20, gt=0)
    management_plan_stages: int = Field(default=50, gt=0)

    # Authentication / session configuration.
    app_secret_key: str = Field(default="", repr=False)
    # Former APP_SECRET_KEY values (comma-separated) that stay readable during
    # a key rotation; see .env.example.
    app_secret_previous_keys: str = Field(default="", repr=False)
    session_cookie_name: str = "at_session"
    session_cookie_secure: bool = False
    session_ttl_hours: int = 168
    login_challenge_ttl_seconds: int = 300

    # Argon2id parameters. Defaults follow the RFC 9106 second recommended
    # option (t=3, m=64 MiB, p=4) and are configurable per installation.
    argon2_time_cost: int = 3
    argon2_memory_cost: int = 65536
    argon2_parallelism: int = 4

    # TOTP.
    totp_issuer: str = "AppTrek"
    totp_backup_code_count: int = 10
    # Wrong codes allowed per challenge before it is locked; also the account
    # and per-IP failure ceiling within ``login_rate_limit_window_seconds``.
    totp_max_attempts: int = 5

    # One-time install token accepted by bootstrap from a non-loopback caller.
    # Empty disables remote bootstrap entirely (the safe default).
    setup_token: str = Field(default="", repr=False)

    # Invitations.
    invitation_ttl_hours: int = 168

    # Login rate limiting (failed attempts per email + IP within a window).
    login_rate_limit_max: int = 10
    login_rate_limit_window_seconds: int = 900

    # Deployment is expected behind nginx; the last X-Forwarded-For entry is
    # the address observed by the proxy. The header is only trusted when the
    # immediate peer is in ``trusted_proxies`` (comma-separated IPs/CIDRs).
    trust_forwarded_for: bool = True
    trusted_proxies: str = "127.0.0.1/8,::1/128"

    # Durable pipeline (outbox/jobs/idempotency/SSE). PostgreSQL is the only
    # queue; the worker polls, so the default is intentionally modest.
    worker_id: str = ""
    worker_heartbeat_path: str = "/tmp/worker-heartbeat"
    worker_poll_interval_seconds: float = 1.0
    job_lease_ttl_seconds: int = 60
    outbox_batch_size: int = 50
    worker_job_batch_size: int = 10
    idempotency_ttl_hours: int = 24
    # External harness lease: an assignment claimed by a token returns to the
    # open pool after this many minutes without activity (ТЗ-03 D1).
    harness_claim_ttl_minutes: int = 60
    sse_poll_interval_seconds: float = 0.5
    sse_heartbeat_seconds: float = 15.0
    # Out-of-order safety window for the outbox id/commit race: re-read events
    # created within this many seconds so a late lower id is not lost. Delivery
    # stays at-least-once; consumers deduplicate on the payload id.
    sse_grace_seconds: float = 5.0
    # A reconnect whose cursor lags the outbox by more than this many ids is
    # refused with ``409 resync_required`` instead of silently replaying an
    # unbounded backlog; the client must re-read state over REST.
    sse_resync_max_lag: int = 1000

    # Model Gateway (ТЗ-03 stage 1/4). ``gateway_egress_allowlist`` is a
    # comma-separated list of ``host`` or ``host:port`` entries that may be
    # reached over plain HTTP (e.g. a LAN model server) or that may resolve to
    # a private address over HTTPS. Public HTTPS endpoints are always permitted;
    # every other scheme and any private/metadata target is rejected.
    gateway_egress_allowlist: str = ""
    # Full URL of an HTTP proxy for provider egress (e.g. http://192.0.2.10:1081);
    # the proxy resolves provider names on its side. Empty = connect directly
    # to the pinned address (the default, unchanged behaviour).
    gateway_egress_proxy: str = ""
    # Loopback browser origin for an SSH-forwarded sign-in to the personal server.
    diagnostic_retention_days: int = Field(default=30, ge=1, le=3650)
    chatgpt_local_origin: str = ""
    # Exact HTTPS origin of the self-hosted web app and its paired Windows helper.
    chatgpt_server_origin: str = ""
    gateway_default_timeout_seconds: int = 30
    gateway_prompt_chars_per_token: int = 4
    # LLM-01 §3.3: reserve S above the input estimate. The estimate is a
    # character count divided by chars_per_token, so a small relative plus a
    # fixed margin keeps the answer from being shortened by estimation error.
    gateway_token_safety_ratio: float = Field(default=0.05, ge=0, le=0.5)
    gateway_token_safety_tokens: int = Field(default=16, ge=0, le=4096)
    gateway_test_rate_limit_max: int = 5
    gateway_test_rate_limit_window_seconds: int = 60

    # Colleague runtime (ТЗ-03 stage 2). The context manifest is bounded by an
    # explicit token budget; the collaboration tool loop is capped so a model
    # cannot run forever. Document bodies are limited to protect the DB.
    colleague_context_message_limit: int = 50
    # Tokens reserved for the model's answer and for the tool schemas when the
    # per-call context manifest is checked; overflow blocks before the call.
    colleague_context_reserve_tokens: int = 512
    colleague_tool_max_steps: int = 6
    colleague_document_max_bytes: int = 2 * 1024 * 1024
    # Optional override for document import roots (comma/OS-path separated).
    # When empty the repository ``docs`` directory is used.
    apptrek_docs_path: str = ""

    # Chat attachments (UX-CHAT-02 C1). Binary payloads live on disk under
    # this directory; the database keeps only metadata. In Compose this is a
    # named volume mounted into the api and worker services.
    attachments_dir: str = "/data/attachments"

    # GitHub adapter (ТЗ-03 stage 3). The adapter never calls the real GitHub in
    # tests: ``api_base_url`` may point at a local fake listed in the egress
    # allowlist. Diff payloads are truncated at ``github_max_diff_files``.
    github_default_api_base_url: str = "https://api.github.com"
    github_timeout_seconds: int = 10
    github_max_diff_files: int = 300

    # Publication reconciliation (ТЗ-03 F). The worker polls publications that
    # were reported but not yet observed in the base branch. A zero interval
    # disables polling (manual confirmation only). Each poll handles at most
    # ``publication_poll_batch`` publications and gives up on a publication
    # after ``publication_poll_max_attempts`` transient adapter failures.
    publication_poll_interval: int = 60
    publication_poll_batch: int = 10
    publication_poll_max_attempts: int = 20
    # A reported merge is only awaited for a bounded time; after the deadline it
    # becomes an explicit ``needs_attention`` row instead of polling forever.
    publication_poll_deadline_seconds: int = 24 * 3600
    # Exponential backoff between attempts (capped) keeps a long-waiting merge
    # from generating steady GitHub traffic.
    publication_poll_backoff_cap_seconds: int = 30 * 60
    # Alternative evidence (manual_check/url/document) may satisfy the check
    # verdict only when the project explicitly opts in.
    publication_allow_manual_evidence: bool = False


@lru_cache
def get_settings() -> Settings:
    return Settings()
