# HTTP contract

The running FastAPI service publishes the machine-readable contract at /api/openapi.json and interactive documentation at /api/docs. Start with GET /api/v1/health, /api/v1/ready and /api/v1/version. The API version is part of the path. Archive the generated OpenAPI response with the matching build revision for client testing.

Use POST /api/v1/auth/login and the returned CSRF token in X-CSRF-Token for cookie mutations. Keep the token and session private. An external client uses a separately issued scoped bearer token. Membership and policy still apply. Read the required request schemas in OpenAPI before issuing commands. Never derive privileges from returned text.

- Projects and tasks: GET /api/v1/projects, GET /api/v1/projects/{project_id}/tasks. Use the current expected version for mutations.
- Task specification workflow: create a task with `spec_workflow: true` or use `use_spec_workflow: true` on the owner's first draft write for an unassigned task. `GET /tasks/{task_id}/spec-revisions` returns immutable Markdown revisions, the working and approved revision IDs, and the current working status. A null workflow status denotes legacy selection. `POST /tasks/{task_id}/spec-revisions/{revision_id}/decision` requires a project owner session, CSRF, `expected_version`, and `decision` (`discuss`, `return`, or `approve`). The decision targets the working revision. Drafts do not change the execution revision. A claim requires an approved revision in this workflow and keeps its revision until a new explicit claim. If the owner approves a replacement, attempts to renew or submit against the old claim get `stale_spec`. Starting and approving are separate operations.
- Task management uses `/projects/{project_id}/tasks/{task_id}/management/channel` with the same message and turn contract as strategy. The owner and current manager can read it. Both channels return structured proposals with the source message ID and subject digest. An owner may POST `digest` and `decision` (`accept` or `reject`) to `/proposals/{proposal_id}/decision` below the channel. Accepted strategic proposals create tasks and directions atomically. Accepted specification proposals save a draft with the expected task version. Replaying a decision on the same proposal never reapplies its effects. `task.spec_saved`, `task.spec_discussing`, `task.spec_returned` and `task.spec_approved` notify clients to reread the task or its events. These notifications contain identifiers and versions.
- The task management channel also supports `assign_executor`, `assess_result`, `assign_reviewer` and `request_revision` proposals. They bind the task version and approved specification, plus the assignment and submission where applicable. Applying an executor proposal calls the same `start` command as direct assignment. The execution projection distinguishes an assignment, an acknowledged claim and confirmed work. A result assessment is a recommendation. Review routing applies only to the selected submission. Rework references a blocking review of that result. Once the configured `MGT_REVISION_LIMIT` is reached (default 3 per approved specification), the owner can still explicitly return the task for changes through the task command.
- The owner's session can read `GET /tasks/{task_id}/assignment-package`. It returns Markdown and the exact assignment, task version and approved specification IDs. `POST /tasks/{task_id}/assignment-package/delivery` records manual delivery with those values and CSRF. Downloading, copying and recording delivery never marks work started. An administrator recording the executor's report may pass `on_behalf_of` to the existing submissions endpoint. `payload.report_markdown` holds the report. The API retains the actual recorder and the executor separately.
- REST L1 submissions accept optional `report_markdown` and `links` fields alongside the existing summary, commit, criteria and evidence. Assignment status returns recorded rework under `rework` for the referenced submission.
- `GET /tasks/{task_id}/submissions` includes review history, selected reviewer, accepted rework and acceptance decisions for each submission. `GET /tasks/{task_id}/submissions/{submission_id}/review-package` returns the exact specification and submitted material as Markdown. Existing project authentication applies.
- `POST /tasks/{task_id}/result-acceptance` requires a session and CSRF, the expected task version, submission ID and reason. An optional review ID selects the approving review; an optional limitations field records residual issues. The existing `approve` policy and independent review and evidence requirements apply. The executor cannot accept their own result. An identical decision by the same actor can be replayed. `GET` on the same route returns decision history. Acceptance leaves the task in Review. For tasks with the explicit specification workflow, the `approve` task command closes an accepted current submission after the existing publication gate. `task.result_accepted` carries IDs and a version only. Consumers reread through authorized APIs. Acceptance neither performs a merge nor triggers knowledge writes.
- Project task structure: GET /api/v1/projects/{project_id}/task-structure returns direction counts and task links for project members. Only the owner and current lead receive plan-stage links and progress from this projection. POST /projects/{project_id}/directions creates a direction with an idempotency key and optional origin task. PATCH /projects/{project_id}/directions/{direction_id} uses expected_version. Task creation accepts direction_id, parent_task_id and optionally linked_task_id with link_kind. PATCH /tasks/{task_id}/structure takes expected_version, nullable direction_id and parent_task_id, and move_subtree (default false). A parent must be in the same direction. POST /tasks/{task_id}/links uses expected_version, target_task_id, kind and remove (default false). Only dependency links affect the execution gate. All IDs are validated within the project.
- Project ideas (PRJ-01.6): GET /api/v1/projects/{project_id}/ideas lists project ideas with status, author and message count for project members and the tasks:read scope. POST below that path creates an idea (title, optional description and category) with an idempotency key and the tasks:write scope. GET /api/v1/ideas/{idea_id} returns the idea, its discussion messages and the append-only decision history (decisions). PATCH /api/v1/ideas/{idea_id} edits title, description or category with expected_version (the author, project owner, administrator or lead); title cannot be null, and an accepted idea can be edited only after an explicit decision returning it to consideration. POST /api/v1/ideas/{idea_id}/messages adds a discussion message; the first message moves a new idea to discussing. POST /api/v1/ideas/{idea_id}/decision records the consideration outcome (matured, accepted, deferred, rejected or discussing) with expected_version and appends it to the decision history; deferred and rejected require a reason, and linked_task_id is accepted only for an accepted idea of the same project. A decision is available to the owner, administrator or current lead. All idea mutations lock the idea row and compare expected_version on the current committed state, so concurrent edits, comments and decisions serialize and a stale writer gets 409 stale_version. An idea is never a task and never creates an assignment by itself. Project policy actions idea.create, idea.edit, idea.comment and idea.decide are evaluated by the single policy engine; idea.* invalidation events go through the stream.
- GET /projects/{project_id}/activity projects public-to-project domain events. It excludes audit details, administrative records and private conversation contents. GET /tasks/{task_id}/execution projects the current assignment and blockers with bounded run history. The stream delivers invalidation events. Re-read state over REST.
- Project members: GET /api/v1/projects/{project_id}/members includes the configured model identifier or the declared external model for each member. The model field is null when no model is recorded. Project membership and read scope are required.
- Team matrix: PUT /api/v1/projects/{project_id}/team requires a project owner or administrator session and CSRF. Send the current participant UUID to {role, functions} map as expected and the complete requested map as members. Send lead_id, advisor_id, lead_version, advisor_version and policy_version from the current project state. Only the owner may change the lead or advisor. A successful response returns the updated members. Changes to membership, permissions, functions and management assignments commit together. On 409 reload the project and its members before resubmitting.
- Management (sessions only): GET /api/v1/projects/{project_id}/management/state returns the current lead, advisor, assignment versions, policy version, requested mode, effective autonomy, configuration access and blockers. The project detail includes the same management object. GET does not grant role permissions.
- PUT /api/v1/projects/{project_id}/management/settings requires an active project owner session, CSRF and Idempotency-Key. Send advisor_id (participant UUID or null), advisor_version, lead_version, policy_version and mode (a1, a2 or a3). On 409 reload state before making a new decision. An advisor must be an active non-viewer. A participant may hold both management roles. Clear or transfer each assignment before archiving the participant or removing membership. Task assignments and task autonomy are unchanged.
- Permanent management conversation (owner and current project lead sessions only): POST /api/v1/projects/{project_id}/management/channel opens the existing project channel or creates it once. GET on the same path returns a 50-message page, an optional `before` cursor and the latest turn. POST /messages below the channel requires CSRF and Idempotency-Key. Send `body`, `lead_version` and intent `note`, `request_reply` (owner) or `reply` (human lead, with `run_id`). POST /turns/{run_id}/stop or /resume requires the owner and the current turn `generation`. An uncertain dispatch is never sent again automatically. A persisted reply can be published after recovery without another provider call.
- MGT-01.3 plan preparation: POST /api/v1/projects/{project_id}/management/channel/plan-proposals requires the project owner session, CSRF, Idempotency-Key, request and current lead_version. It starts the consultation protocol against the assigned manager and advisor. GET /plan-proposals/latest returns its protected state. POST /plan-proposals/{consultation_id}/responses accepts one strict `consultation.v1` JSON response from the current human participant only. Internal AI participants use the existing Job and Model Gateway path. An external participant without a delivery adapter remains visibly blocked. The protocol is draft → advisor opinion → manager final, or one combined manager clarification → one advisor reply → manager final. Invalid or repeated turns are rejected. The result remains an unapproved proposal; this stage has no activation or task-creation operation.
- Management plan versions use GET /plans below the protected management channel (owner and lead sessions). It returns the active revision, version history, optional before cursor, current stage and progress version. To revise a plan, send base_revision_id and progress_version from the channel in POST /plan-proposals. POST /plans/{revision_id}/decisions accepts approve, reject or request_changes with the digest, progress_version and reason. POST /plans/{revision_id}/advance requires the same versions, current stage_id, a map of criterion to evidence UUID and next_detail when a stage enters the detailed window. Both commands require CSRF and Idempotency-Key. Applying an approval changes the active revision atomically. Stage advancement updates progress and preserves the revision content.
- Management task batches are scoped to the current and next unfinished stages. POST /task-batches below the protected management channel takes revision_id, progress_version and reason. GET /task-batches/latest returns the state, proposed operations, conflicts and results. The human lead submits the structured reply through POST /task-batches/{id}/response. The internal AI lead uses Model Gateway. POST /task-batches/{id}/decision takes digest, decision and reason. The owner can resolve a conflicting item against a listed task UUID or drop it via POST /task-batches/{id}/resolve. This changes the digest. Cancel via POST /task-batches/{id}/cancel. A task batch can propose new directions and place newly created tasks in an existing or proposed direction, nest them under a parent or link them as a continuation. The proposed structure is included in the decision digest and applied in the same transaction. Batch-created cards start in idea with empty team and no assignment. Both the usual task start and external claim reject incomplete or archived predecessors.
- A stopped in-flight management turn can recover the same accounted response. Stopping a model turn preserves its parent consultation or batch. Use the separate cancellation route to close that process. GET /consultations/{id} below the management channel returns the protected consultation and its call journal. The private SSE event management.channel_changed carries only a project invalidation hint to current owner and lead sessions. Re-read the protected REST resource on receipt or reconnect.
- Documents: POST /api/v1/projects/{project_id}/documents/import with operator-approved server paths, keys and hashes. See backend/app/api/v1/documents.py for exact modes. Importing drafts grants no authority.
- Optional draft CLI: prepare a trusted JSON manifest such as [["guide","guide.md",[]],["notes","notes.md",["guide"]]]. Set APPTREK_URL, APPTREK_PROJECT_ID and a scoped APPTREK_TOKEN via protected environment variables. Run python scripts/import_draft_tz.py --manifest manifest.json --source-root /docs --local-docs docs with matching inputs. Keep private manifests outside the checkout.
- External execution: inspect assignments under /api/v1/harness/assignments. Claim, preflight, renew and submit against the pinned revision. A claimed executor can send work_started: true with the current version on renew when they begin work. A regular renewal only extends the lease. A recorded external submission closes the run. Keep a stable idempotency key for retries of the same request. Re-read state on conflict and stop on revocation. A merge claim still needs reconciliation. See scripts/harness_example.py and scripts/executor_preflight.py.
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

## Provider and repository changes

- The account owner authorizes login through the device flow. The provider
  UUID and model references remain stable. Enabled models of a connected
  account are available to internal colleagues. Each interactive request
  checks project membership, policy, budget and session validity.
- To switch back, the signed-in owner sends a provider PATCH with switch_to_key,
  kind openai_responses, base_url and a fresh api_key. Omitting api_key on an
  ordinary PATCH retains the key only for the same recipient and protocol.
  An explicit null selects unauthenticated access on a compatible connection.
- Refresh accepts the stored provider ID only. catalog_present is nullable.
  Only a complete response establishes absence. A catalog may report both a
  maximum and a smaller runtime_context. manual_context protects a saved
  declaration. reported_output, model and provider max_output_tokens and
  revision max_tokens are independent nullable ceilings. The smallest known
  ceiling applies within the window. Without one, reserve one quarter of the
  context up to 8192 tokens, at least one, subject to the prompt reserve floor.
  A subscription stream has independent resource bounds. Excess usage, when
  supplied, prevents publication. This does not cap billing at the provider.
- On PUT /api/v1/projects/{project_id}/repository, omit token or send null to
  leave it alone. An existing binding requires replace_token=true to accept
  a replacement or explicit clearing. A changed destination cannot inherit a key.

## Assignment and identity contracts

All paths below are relative to /api/v1. Use session authentication and the
normal CSRF protection for changes. IDs refer to UUIDs, never mentions.

- PUT /roles/secretary takes previous and candidate colleague IDs and version
  (seat_version). PUT /projects/{project_id}/lead uses participant IDs and
  lead_version instead. For an empty seat send null as previous and 0 as
  version. On conflict reload before confirming another transfer.
- GET /projects/{project_id} includes assignment information and exposes
  lead_candidates to authorized users. Project creation accepts lead_id.
  POST /projects/{project_id}/lead/commands?version=N takes project_id,
  action and the task arguments. N is the assignment version. For plan
  and start send task_id and the task version in the body. Start also
  needs assignee_id. A lead:manage token is separate from worker scopes
  and bound to the external lead and assignment version at issue time.
- PUT /colleagues/{colleague_id}/identity takes previous (current handle),
  name and handle. Old handles remain reserved. POST
  /colleagues/{colleague_id}/participant links a colleague to a participant.
- A colleague has no global working role: POST /colleagues accepts no role
  field and PATCH /colleagues/{colleague_id} does not edit one. The single
  system secretary seat is represented by the boolean flag
  is_system_secretary (internal colleagues only, at most one) and moves only
  through PUT /roles/secretary. Working roles are assigned inside projects.
- A document proposal decision requires the matching document_digest for
  approval. Losing the secretary seat or changing the base invalidates
  application of the proposal. A later transfer back does not revive it.

## Automatic response length

Omit max_output_tokens on provider and model writes and max_tokens on
colleague, revision and completion writes. Null is accepted for compatibility.
On provider and model PATCH, null clears the saved manual value, omission
preserves it. Numeric overrides return HTTP 422. Read responses retain old
values to explain historical limits. A null limits.max_output.effective
means the maximum is unknown before the request. Completion responses
include limits with estimated input, margin, source, allowed_output and
billed_upper_bound. Actual usage is on the run. With no known ceiling,
optional output fields are omitted. Mandatory fields require a confirmed
ceiling, otherwise limit_data_unavailable is returned before inference.
