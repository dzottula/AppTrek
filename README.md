# AppTrek

> AppTrek is an experimental, self-hosted AI project management platform currently in early development. It is not yet ready for production use.

AppTrek is a control plane for hybrid human/AI teams. Work is organized as projects and tasks on a Kanban board, and AI colleagues (persistent personas with their own identity, memory, skills and history) participate in discussions, propose work and take assignments through the same server-side rules as people.

Everything runs on your own infrastructure. PostgreSQL is the operational source of truth and Git remains the version store for artifacts; AppTrek itself never executes code on the server.

## Status

- Experimental, early stage. APIs, data model and UI change frequently.
- There is no support commitment, release schedule or compatibility promise.
- No built-in code execution: an external harness (a separate process or machine) claims assignments over the REST API, does the work and submits the result for independent review.

## Main concepts

- **Projects and tasks.** Projects belong to their people; tasks move across a five-column board with an explicit lifecycle (specification revisions, submission, review, approval, publication, acceptance).
- **AI colleagues.** A colleague is a persistent participant (stable identity and memory). Its model is configuration, not identity: changing the model is an explicit recorded event, never a silent fallback.
- **Policy Engine.** One server-side policy engine evaluates risk and autonomy for every action and decides what a human must approve. Authorization and technical feasibility are checked separately.
- **Proposals instead of direct writes.** AI colleagues do not write content into the project directly: they produce an immutable proposal, which a trusted service applies deterministically.
- **Discussions, documents and decisions.** Append-only revisions, voting, stop switches and an audit trail recorded in PostgreSQL.
- **Model Gateway.** Provider calls go through the server: keys are encrypted at rest, egress is restricted by an allowlist, and budgets are reserved and accounted per project.
- **External execution.** Work that needs a repository, build or tests is done by an external harness through REST L1 with scoped tokens, branch and head SHA evidence, and server-verified publication facts.
- **Coordination and external lead.** A read-only coordination scope lets an external bridge watch active tasks; a separate `lead:manage` scope lets an external project lead create and plan low-risk tasks through recorded commands. Both are optional and revocable.

## Technology stack

- **Backend:** Python 3.11, FastAPI, SQLAlchemy 2, Alembic, PostgreSQL 16.
- **Worker:** a PostgreSQL-backed job queue and transactional outbox processed by a separate worker process (no Redis or message broker).
- **Frontend:** React 18, React Router 7, Vite, TypeScript (strict), a small in-repo design system, RU/EN locales and two themes.
- **Deployment:** Docker Compose (database, migrations, API, worker); nginx as an example reverse proxy with an unbuffered SSE stream.

## Quick start (local)

Requirements: Docker Engine with Docker Compose v2. Python 3.11+ and Node.js 22 are only needed for tests and for building the frontend.

```bash
cp .env.example .env
# edit .env: set a local POSTGRES_PASSWORD and a unique APP_SECRET_KEY
docker compose build
docker compose up -d
docker compose ps
curl http://127.0.0.1:8000/api/v1/health
curl http://127.0.0.1:8000/api/v1/ready
curl http://127.0.0.1:8000/api/v1/version
```

Compose starts PostgreSQL, runs `alembic upgrade head` in the `migrate` service, then starts `api` and `worker`. The API port is published on loopback only. The shared project `docs/` directory is mounted read-only into the backend containers at `/docs`; draft specification import reads Markdown files from there (`APPTREK_DOCS_PATH`, default `/docs`).

The first owner is created once through `POST /api/v1/auth/bootstrap` (or the `/setup` page). From a loopback address no extra token is required; from anywhere else set `SETUP_TOKEN` in `.env` and send it as the `X-Setup-Token` header. Further people join only by personal invitations. Two-factor authentication (TOTP) can be enabled per account.

The frontend is a separate application. Build it locally and serve `frontend/dist` with nginx (see `deploy/nginx/apptrek.conf`) or run the Vite dev server:

```bash
cd frontend
npm ci
npm run build
```

## Configuration notes

`.env.example` documents every supported variable. A few worth knowing:

- `APP_SECRET_KEY` encrypts stored secrets (TOTP secrets, provider keys, repository tokens) and participates in scoped-token and CSRF hashes. To rotate it, set the new key, list old keys in `APP_SECRET_PREVIOUS_KEYS`, restart `api` and `worker`, run `python -m app.cli.rotate_secret --dry-run` and then without the flag, re-issue scoped tokens, and finally remove the old keys.
- `GATEWAY_EGRESS_ALLOWLIST` lists hosts (optionally `host:port`) allowed for plain HTTP or private-address resolution; `GATEWAY_EGRESS_PROXY` optionally routes provider egress through an HTTP proxy.
- `CHATGPT_LOCAL_ORIGIN` enables the optional personal "Sign in with ChatGPT" flow through a loopback browser origin (requires an egress proxy and `APP_SECRET_KEY`).
- `HARNESS_CLAIM_TTL_MINUTES`, `PUBLICATION_POLL_*` and `COLLEAGUE_CONTEXT_RESERVE_TOKENS` tune the external harness lease, publication reconciliation and colleague context budget.

## External bridge and lead scripts

`scripts/` contains dependency-free helpers for external execution; none of them runs on the AppTrek server:

- `scripts/harness_example.py` — minimal REST L1 client (list/claim assignments, submit evidence, request review).
- `scripts/colleague_bridge.py` — standalone Linux L1 bridge: watches assignments, launches an external coding launcher, submits patch facts, wakes configured role handlers and serves an MCP endpoint for project summary/lead commands.
- `scripts/executor_preflight.py` — single-use document integrity preflight run in an isolated container on the external executor.
- `scripts/windows_lead.py` — optional Windows helper that reads the lead MCP over an SSH loopback tunnel.
- `deploy/bridge/` — an example systemd unit and JSON configuration templates for the bridge.

The bridge expects its own launcher binaries (`harness-one-shot`, `harness-cancel`) in a directory given by `bin` in the assignment configuration. Tokens (`ap_...`) are passed through environment variables and are never written to Git or command lines.

## Development and tests

Backend tests use a real PostgreSQL database (SQLite is not supported):

```bash
docker run -d --name apptrek-test-db -e POSTGRES_USER=apptrek \
  -e POSTGRES_PASSWORD=choose-one -e POSTGRES_DB=apptrek \
  -p 127.0.0.1:5432:5432 postgres:16-alpine

cd backend
DATABASE_URL=postgresql+psycopg://apptrek:***@127.0.0.1:5432/apptrek \
  APPTREK_IT=1 pytest -q
```

Optional opt-in checks: set `APPTREK_TEST_PYTHON_IMAGE` (pinned local image ID) for the external preflight test and `APPTREK_TEST_BROWSER=1` (after `npm run build`, with Playwright available) for the browser L1 test.

Frontend checks:

```bash
cd frontend
npm ci
npm run typecheck && npm run test && npm run build
```

## Repository layout

- `backend/` — FastAPI application, domain services, Alembic migrations, tests.
- `frontend/` — React/Vite single-page application.
- `deploy/` — container image definition, an example nginx configuration and example bridge units/config templates.
- `scripts/` — standalone clients and helpers for the external harness and lead bridge.
- `docs/` — public documentation.

## Security and license

- Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).
- Licensed under the MIT License, see [LICENSE](LICENSE) and
  [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
