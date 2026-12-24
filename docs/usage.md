# First working project

Follow the [installation guide](../README.md) to create the owner, remove the setup token, then sign in. In Projects choose New project, enter a name and confirm. Open its board and create an idea with a title. Reload to verify persistence. A repository and a paid model are optional for these steps.

Add project members explicitly. A job title alone does not grant administrator privileges. Invite a separate reviewer before attempting independent review. Write acceptance criteria, pin the specification, plan, assign, review evidence and handle a returned submission before approval. A publication request does not prove a merge.

An internal colleague uses an enabled model configuration. Changing the model creates a new revision for subsequent runs. An external colleague works through a separately registered client without an internal model. Adding an external colleague does not start a process. Scope tokens narrowly and revoke them when work ends.

Use Discussions for project or task messages. Mentions can cause paid calls for internal colleagues. Review budgets first. Use Documents to upload text or import approved sources. Access to project knowledge follows membership. Diagnostics in Logs help explain failures. Empty or disconnected sections do not guarantee that an action is available.

Signing in with a personal ChatGPT plan happens entirely on the server through a one-time device code. The application shows the code and the address https://auth.openai.com/codex/device; the user opens it in any browser and approves the sign-in there, so no local helper has to be installed and nothing listens on this computer. The action requires explicit consent before it starts. After approval the tokens are stored encrypted at rest (with a key derived from APP_SECRET_KEY) and are never shown to the browser. Once sign-in completes the model is chosen from the account's model catalog; checking a model is a separate action that sends a real request and therefore consumes the plan's rate limit. Signing out removes local access and reports any pending remote revocation. The confirmation page identifies Codex CLI. Only approve a code you initiated on a server you control. If permitted by the provider, account-wide consent allows internal colleagues to use the plan for authorized discussion turns across projects. Earlier restricted connections need explicit consent before this scope expands. Pausing keeps the account connected.

Refresh reads the saved connection only. A model missing from a complete response stays in the catalog with its settings. Model checks consume quota. A blank answer limit inherits applicable limits. Remove an existing provider ceiling explicitly to allow larger responses. Prompt sizes are estimates. A subscription transport may report output usage only after generation.

To change an existing repository token select Replace token and save. Cancelling clears the replacement. Checking access uses the stored binding.

## Assigning responsibility

In Settings, open Secretary to see the current colleague. An instance
administrator can select an active internal colleague and confirm the transfer
from the colleague card. Review the instruction and model before saving a
new configuration. Reusing an earlier revision creates a new history entry.
Where tools are available, the secretary can propose a document change.
Review its contents and base before approval.

In Project Team, the project owner selects one eligible member as lead.
Viewers need a separate membership change first. The secretary and project
lead assignments are independent. Changing a lead does not grant ownership,
review or merge privileges.

- A human lead uses the task actions in Project Team.
- For an internal lead, the owner can issue an explicit discussion command
  such as `@alice /lead {"project_id":"<project UUID>","action":"create","title":"Review scope"}`.
  Substitute the actual handle and project UUID.
- For an external lead, assign the role first. In project integrations
  expand the token form, select the project lead preset and review the
  scope. Copy the secret when issued. Revoking a token keeps the assignment.
  Reassigning the role invalidates the old access.

Before upgrading from schema 0030, stop writers and workers, back up data
and run `python -m app.cli.role_preflight` from backend with DATABASE_URL set.
Compare the aggregate counts after `alembic upgrade head`. Resolve missing
assignments explicitly with each project owner. Reissue legacy lead tokens
only after reviewing the recipient. Verify access before enabling workers.
For rollback restore the matching pre-upgrade snapshot and application
together in isolation. Keep workers stopped until pending operations and
reservations have been reconciled.
