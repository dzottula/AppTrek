# AppTrek — architecture overview

This is a short public overview. AppTrek is a self-hosted control plane for
hybrid teams of people and AI colleagues.

## Components

- **api** — FastAPI application. Serves the REST API under `/api/v1` and the
  OpenAPI schema at `/api/openapi.json`. All authorization, policy and audit
  decisions happen here.
- **worker** — a separate Python process that reads a PostgreSQL-backed job
  queue: transactional outbox delivery, AI colleague turns, budget
  reconciliation and GitHub publication polling.
- **db** — PostgreSQL 16, the operational source of truth.
- **frontend** — a React/Vite single-page application. It is a static bundle,
  served separately (for example by nginx) from the same origin as the API.
- **external harness and bridge** — not part of AppTrek. A separate client
  claims assignments through the REST L1 API, does work in its own environment
  and submits results with branch/commit evidence. Standalone helper scripts
  (`scripts/colleague_bridge.py`, `scripts/executor_preflight.py`,
  `scripts/harness_example.py`) illustrate the client side; a read-only
  coordination scope and an optional `lead:manage` scope let an external lead
  watch active tasks and issue recorded low-risk planning commands.

There is no built-in runner, sandbox or shell. AppTrek never executes submitted
code; it records, verifies and gates it.

## Data and lifecycle

- **Identity:** participants are people or colleagues. A colleague has a
  persistent identity (UUID, memory, skills, history) that stays constant when
  its model changes; a model change is a recorded configuration event.
- **Boundaries:** installation → project → task. Memberships and roles are
  scoped to an installation or a project, and there is no separate workspace
  entity.
- **Tasks:** a task moves over a fixed board (Backlog, Ready, In Progress,
  Review, Done) and has an explicit lifecycle: specification revisions, an
  assignment, a submission with evidence, an independent review, an approval, a
  publication fact and human acceptance. States are not mixed: "accepted" is
  not the same as "done", and "done" requires an observed publication.
- **Content:** discussions, messages, documents and task specifications are
  append-only revisions. Re-importing identical content is a no-op.
- **Proposals:** AI colleagues never write content into a project directly.
  They create an immutable proposal (content plus SHA-256); a trusted service
  applies it deterministically, without a language model in the write path.
- **Audit:** security-relevant actions are recorded as audit rows with the
  actor, effective client IP and reason.

## Policy and trust boundaries

- One server-side **Policy Engine** evaluates every action. Operations carry a
  risk level and an autonomy level; risk grows the required review depth and
  high/critical risk requires a human decision.
- Authorization (who may act) and feasibility (can the system do it) are
  checked independently.
- Stop switches exist at installation, project and participant level.
- Request idempotency keys make create/claim/retry operations safe to repeat.

## Authentication

- Email and password (Argon2), server-side sessions in an HttpOnly cookie with
  a CSRF token required on every unsafe request, optional TOTP second factor
  with hashed single-use recovery codes.
- Scoped bearer tokens for automation and external harnesses (`ap_...`),
  stored only as HMAC hashes, bound to a project, a purpose, an optional
  expiry and revocable at any time. Standalone scopes cover coordination
  reading (`coordination:read`) and external lead commands (`lead:manage`);
  they are never combined with assignment scopes.
- Secrets stored in the database (TOTP secrets, provider keys, repository
  tokens) are encrypted at rest with a key derived from `APP_SECRET_KEY`;
  a documented rotation procedure re-encrypts them.

## Model gateway

AI colleagues and the system assistant talk to model providers through the
server-side model gateway:

- provider credentials are stored encrypted and never returned to the browser;
- outbound calls are checked against an egress allowlist; loopback and cloud
  metadata addresses stay blocked;
- prompts include a bounded context manifest with an explicit token budget;
- provider egress can optionally be routed through an HTTP proxy, and an
  optional personal "Sign in with ChatGPT" flow uses a one-time device code:
  the server requests the code, shows it with the provider's verification page
  and polls the provider until the user approves, while the resulting tokens
  are encrypted at rest on the server and never returned to the browser;
- documents can be imported from the read-only `/docs` mount into project
  documents (Markdown only, content-addressed revisions);
- budgets are reserved and accounted per project, with the reservation held
  without blocking a database lock during the provider call;
- if a provider fails, the colleague is switched to a manual path explicitly
  instead of silently falling back to another model.

## External execution (REST L1)

An external harness authenticates with a scoped token and can list and claim
assignments, read the specification and its document references, submit a
result (branch, head SHA, evidence per acceptance criterion), report blockers
and request review. The server checks criteria, evidence freshness and review
independence. Publication is confirmed only from facts observed in the
repository (merged SHA in the base branch), never from a manual claim.

## Deployment shape

Docker Compose runs `db`, `migrate`, `api` and `worker`. The API port is
published on loopback; nginx (see `deploy/nginx/apptrek.conf`) serves the
static frontend and proxies `/api/` with SSE buffering disabled. The `docs/`
directory is mounted read-only at `/docs` for specification import. PostgreSQL
and the worker are not published outside the Compose network. For HTTPS, terminate
TLS in front of nginx and set `SESSION_COOKIE_SECURE=true`.
