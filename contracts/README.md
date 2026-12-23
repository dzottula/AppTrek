# HTTP contract

The running FastAPI service publishes the machine-readable contract at /api/openapi.json and interactive documentation at /api/docs. Start with GET /api/v1/health, /api/v1/ready and /api/v1/version. The API version is part of the path. Archive the generated OpenAPI response with the matching build revision for client testing.

Use POST /api/v1/auth/login and the returned CSRF token in X-CSRF-Token for cookie mutations. Keep the token and session private. An external client uses a separately issued scoped bearer token. Membership and policy still apply. Read the required request schemas in OpenAPI before issuing commands. Never derive privileges from returned text.

- Projects and tasks: GET /api/v1/projects, GET /api/v1/projects/{project_id}/tasks. Use the current expected version for mutations.
- Documents: POST /api/v1/projects/{project_id}/documents/import with operator-approved server paths, keys and hashes. See backend/app/api/v1/documents.py for exact modes. Importing drafts grants no authority.
- Optional draft CLI: prepare a trusted JSON manifest such as [["guide","guide.md",[]],["notes","notes.md",["guide"]]]. Set APPTREK_URL, APPTREK_PROJECT_ID and a scoped APPTREK_TOKEN via protected environment variables. Run python scripts/import_draft_tz.py --manifest manifest.json --source-root /docs --local-docs docs with matching inputs. Keep private manifests outside the checkout.
- External execution: inspect assignments under /api/v1/harness/assignments. Claim, preflight, renew and submit against the pinned revision. Keep a stable idempotency key for retries of the same request. Re-read state on conflict and stop on revocation. A merge claim still needs reconciliation. See scripts/harness_example.py and scripts/executor_preflight.py.
- SSE is a notification channel. After reconnect, refresh authoritative state through REST. Never publish /internal/ through the reverse proxy.

## Personal security

A signed-in human can call GET /api/v1/auth/sessions to list their active sessions
(id, current, created_at, last_seen_at, expires_at). The id is a reference, never
a cookie or bearer credential. GET /api/v1/auth/me also returns session_id for
cookie sessions. DELETE /api/v1/auth/sessions/{session_id} ends another session
of the same user. Use the existing logout route for the current one.

POST /api/v1/auth/password takes current_password and new_password. On success
other sessions and pending login challenges are invalidated. TOTP remains enabled
if configured. Both mutations require the current session and CSRF header.
Never log request bodies or authentication material.


## Provider account sign-in

Session administrators manage their own account via POST under
`/api/v1/model-accounts/{account_id}/`. Use the saved provider UUID or the
nil UUID to start a new connection. The owner and session come from the
server. Send the session CSRF header on each request.

- `status` returns the stored connection state and masked account label. It does
  not test model availability.
- `start` requires explicit consent. Display the returned device code locally.
  Send the operation ID to `poll` at the requested interval, or to `cancel`.
- After approval, send `operation_id`, `name` and `timeout_seconds` to `finish`.
  Check `catalog_ok` separately. Discovered models start disabled. No project,
  colleague, model assignment or generation is created by signing in.
- `disconnect` clears access locally and reports pending remote revocation.
  Disabling the provider only pauses requests.

The model limits response now returns a null `system_limit`. The chosen size
is bounded by the reported model maximum. `reserve` includes the full effective
answer allowance and is at least `reserve_floor`. Prompt sizes are estimates.
