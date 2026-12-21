# AppTrek

[User guide](docs/usage.md) | [Build, isolated tests and recovery](docs/operations.md) | [HTTP contracts](contracts/README.md) | [Development](AGENTS.md)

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

## Quick start (Docker Compose)

Requirements: Docker Engine with Docker Compose v2 (Docker Desktop on Windows/macOS works; allow the container ports on loopback only). Python 3.11+ and Node.js 22 are only needed for tests and for building the frontend.

### 1. Prepare `.env` with fresh random values

```bash
cp .env.example .env
```

Generate three independent random values for **this** installation and put them into `.env`
(never commit `.env`, never reuse these values elsewhere, and avoid pasting them into shell
history, chat or logs):

```bash
# URL-safe PostgreSQL password: letters and digits only, safe inside DATABASE_URL
python -c "import secrets; print(secrets.token_hex(24))"

# Application secret key: long random string, the Fernet key is derived from it
python -c "import secrets; print(secrets.token_urlsafe(48))"

# Temporary one-time token for creating the first owner (remove it later)
python -c "import secrets; print(secrets.token_urlsafe(32))"
```

Fill `.env`:

- `POSTGRES_PASSWORD` — the generated hex password (required; an empty value is rejected);
- `APP_SECRET_KEY` — the generated application key (required to encrypt stored secrets);
- `SETUP_TOKEN` — the generated temporary token (needed for the first owner; see below).

Keep `API_PORT=8000` for the default local setup; it is published on `127.0.0.1` only.

### 2. Build and start

```bash
docker compose build
docker compose up -d
docker compose ps
curl http://127.0.0.1:8000/api/v1/health
curl http://127.0.0.1:8000/api/v1/ready
curl http://127.0.0.1:8000/api/v1/version
```

Compose starts PostgreSQL, waits for its health check, runs `alembic upgrade head` in the
`migrate` service (`migrate` exits with code 0), then starts `api` and `worker`. The API port
is published on loopback only. The project `docs/` directory is mounted read-only into the
backend containers at `/docs`; draft specification import reads Markdown files from there
(`APPTREK_DOCS_PATH=/docs`).

### 3. Create the first owner

Open the web interface at `http://localhost:5173/setup` (Vite dev server, see below) or
`http://127.0.0.1:8000/setup` when the frontend is served by the same origin/nginx, and
enter the temporary `SETUP_TOKEN` value from `.env` in the setup token field.

Alternatively call the API directly:

```bash
curl -sS -X POST http://127.0.0.1:8000/api/v1/auth/bootstrap \
  -H 'Content-Type: application/json' \
  -H 'X-Setup-Token: <SETUP_TOKEN from .env>' \
  -d '{"email":"owner@example.org","password":"<at least 8 characters>","handle":"owner","display_name":"Owner"}'
```

Why the token is required: requests that arrive through Docker's published port come from a
Docker bridge address, not from loopback, so the application does not treat
`127.0.0.1:<published port>` on the host as a loopback caller. Without `SETUP_TOKEN` such a
bootstrap request is rejected with HTTP 403 `bootstrap restricted`; with the matching
`X-Setup-Token` header it succeeds (HTTP 201). A request made from inside the API container
itself is loopback and does not need the token.

### 4. Remove the temporary token

After the owner exists, delete the `SETUP_TOKEN` line (or leave it empty) in `.env` and
recreate the containers that read it:

```bash
docker compose up -d --force-recreate api worker
```

The database data in the `postgres_data` volume is preserved. Check that you can still log
in as the owner. A second bootstrap attempt is rejected (HTTP 409 `owner already exists`
once an owner exists), and with an empty `SETUP_TOKEN` a non-loopback bootstrap is rejected
with HTTP 403.

## Frontend

### Local development (Vite dev server)

`frontend/` is a separate React/Vite application. With the Compose stack running:

```bash
cd frontend
npm ci
npm run dev
```

Open `http://localhost:5173/setup` to create the owner (or `/login` afterwards). The Vite
dev server proxies `/api` requests to `http://127.0.0.1:${API_PORT}`: it reads `API_PORT`
from the root `.env` file (default `8000`, see `frontend/vite.config.ts`), so if you change
`API_PORT` in `.env` the development proxy follows it (restart `npm run dev` after changing).

### Static build behind nginx

```bash
cd frontend
npm ci
npm run build      # typecheck + production build into frontend/dist
```

`npm run build` only produces `frontend/dist`; it does not start a server. Serve the
directory with nginx; `deploy/nginx/apptrek.conf` is a complete example:

- `root /var/www/apptrek;` — copy `frontend/dist/*` there (or mount it);
- `try_files $uri $uri/ /index.html;` — SPA fallback for client-side routes;
- `location = /chatgpt-callback.html` — served with `no-store` / `no-referrer` for the
  optional personal ChatGPT sign-in flow;
- `location /api/` — reverse proxy with `proxy_buffering off` and `X-Accel-Buffering: no`
  so server-sent events (SSE) stream without buffering; adjust `proxy_pass` to your API;
- `location ^~ /internal/ { return 404; }` — the internal chat bridge path is never exposed.

Put TLS termination in front of nginx in production and set `SESSION_COOKIE_SECURE=true` in
`.env` when the interface is served over HTTPS.

## Configuration notes

`.env.example` documents every supported variable. A few worth knowing:

- `APP_SECRET_KEY` encrypts stored secrets (TOTP secrets, provider keys, repository tokens) and participates in scoped-token and CSRF hashes. To rotate it, set the new key, list old keys in `APP_SECRET_PREVIOUS_KEYS`, restart `api` and `worker`, run `python -m app.cli.rotate_secret --dry-run` and then without the flag, re-issue scoped tokens, and finally remove the old keys.
- `GATEWAY_EGRESS_ALLOWLIST` lists hosts (optionally `host:port`) allowed for plain HTTP or private-address resolution; `GATEWAY_EGRESS_PROXY` optionally routes provider egress through an HTTP proxy.
- `CHATGPT_LOCAL_ORIGIN` enables the optional personal "Sign in with ChatGPT" flow through a loopback browser origin (requires an egress proxy and `APP_SECRET_KEY`).
- `HARNESS_CLAIM_TTL_MINUTES`, `PUBLICATION_POLL_*` and `COLLEAGUE_CONTEXT_RESERVE_TOKENS` tune the external harness lease, publication reconciliation and colleague context budget.

## External bridge and lead scripts

`scripts/` contains dependency-free helpers for external execution; none of them runs on the AppTrek server:

- `scripts/harness_example.py` — minimal REST L1 client (list/claim assignments, submit evidence, request review).
- `scripts/colleague_bridge.py` — standalone Linux L1 bridge: watches assignments, launches an external coding launcher, submits patch facts, wakes configured role handlers and serves an MCP endpoint for project summary/lead commands. External requirements: Python 3.11+; an executable launcher pair `harness-one-shot` and `harness-cancel` in the `bin` directory configured for the assignment (see `deploy/bridge/assignment.example.json`); a coordination JSON file and the `APPTREK_COORDINATION_TOKEN` / `APPTREK_HARNESS_TOKEN` environment variables; a POSIX/Linux host for real launcher processes (on Windows the POSIX launcher tests are skipped).
- `scripts/executor_preflight.py` — single-use document integrity preflight run in an isolated container on the external executor. External requirements: Docker CLI on the executor and a trusted local Python image pinned by its image ID (the container runs with `--network=none`, read-only root and no credentials).
- `scripts/windows_lead.py` — optional Windows helper that reads the lead MCP over an SSH loopback tunnel. External requirements: Windows 10/11 with the built-in OpenSSH client, key-based SSH access to a Linux host listed in your `~/.ssh/config` (the alias defaults to `apptrek-host` and can be overridden with `APPTREK_SSH_HOST`), `/usr/bin/curl` on that host, and the project UUID configured in `APPTREK_PROJECT_ID` (or the `PROJECT` constant in the script).
- `deploy/bridge/` — an example systemd unit and JSON configuration templates for the bridge.

Tokens (`ap_...`) are passed through environment variables and are never written to Git or command lines.

## Development and tests

### Backend tests (real PostgreSQL 16 required)

Integration tests use a real PostgreSQL database and clear its tables. Use a **dedicated
throwaway database container** — never point `DATABASE_URL` at your working Compose database
or at data you want to keep. SQLite is not supported.

```bash
# 1. Dedicated test database with a single local password
docker run -d --name apptrek-test-db \
  -e POSTGRES_USER=apptrek \
  -e POSTGRES_PASSWORD=<choose-a-local-test-password> \
  -e POSTGRES_DB=apptrek \
  -p 127.0.0.1:5432:5432 \
  postgres:16-alpine

# 2. Wait until PostgreSQL is ready
until docker exec apptrek-test-db pg_isready -U apptrek -d apptrek; do sleep 1; done

# 3. Python 3.11 virtual environment and test dependencies
python3.11 -m venv .venv
source .venv/bin/activate          # Windows Git Bash: source .venv/Scripts/activate
pip install -r backend/requirements-dev.txt

# 4. Same password in DATABASE_URL; migrations; tests
export DATABASE_URL="postgresql+psycopg://apptrek:<choose-a-local-test-password>@127.0.0.1:5432/apptrek"
cd backend
alembic upgrade head
APPTREK_IT=1 pytest -q
```

`APPTREK_IT=1` makes integration tests fail loudly when PostgreSQL is unreachable instead of
being skipped. To stop and remove the throwaway database afterwards:

```bash
docker rm -f apptrek-test-db
deactivate
```

Optional opt-in checks:

- `APPTREK_TEST_PYTHON_IMAGE=sha256:<pinned local Python image ID>` runs the external
  preflight test in an isolated container;
- `APPTREK_TEST_BROWSER=1` runs the browser L1 test with Node.js, Playwright Chromium and a
  built `frontend/dist` (install Playwright in a scratch directory and make it resolvable).

External bridge unit tests (POSIX/Linux; on Windows two launcher tests are skipped):

```bash
python -m unittest discover -s scripts/tests
```

### Frontend checks

```bash
cd frontend
npm ci
npm run typecheck
npm run test
npm run build
npm audit
```

## Identifying the exact revision

`GET /api/v1/version` returns the configured build label, for example
`{"name":"AppTrek API","version":"0.1.0","environment":"development"}`. `version` comes from
the build revision when using [the release procedure](docs/operations.md). A custom APP_VERSION or default 0.1.0 on an unstamped development build is not proof of origin.
To identify the exact source revision use Git: `git rev-parse HEAD` in your checkout, or
`git ls-remote origin main` for the published branch. Record the commit SHA alongside bug
reports and audits.

## Updating pinned GitHub Actions

`.github/workflows/ci.yml` pins `actions/checkout`, `actions/setup-python` and
`actions/setup-node` to full commit SHAs of reviewed releases (the tag is in the trailing
comment). To update one:

```bash
git ls-remote https://github.com/actions/checkout.git refs/tags/vX.Y.Z
```

Verify that the SHA belongs to the expected release commit on GitHub, update the `uses:` line
and the `# vX.Y.Z` comment, and let CI run on a pull request before merging.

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
