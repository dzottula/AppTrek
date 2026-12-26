"""DOG-01.5 H3: complete the archived-pair lifecycle reconciliation.

0034 aligned colleague/participant statuses and revoked tokens/sessions of
archived participants, but an archived executor could keep an ACTIVE
assignment (``released_at IS NULL``), its claim lease stayed valid and
unfinished tasks remained ``in_progress``/``in_review`` under an archived
assignee. This corrective revision finishes the reconciliation on every
database — including installations where 0034 was already applied — and is
idempotent:

* colleague/participant status sync (archive wins), as in 0034;
* tokens and sessions of archived participants are revoked (revoked ones
  stay revoked; no previously revoked right is ever restored);
* active assignments of archived participants are released and their claim
  leases cleared;
* unfinished tasks (in_progress/in_review) assigned to an archived
  participant return to ``planned`` with a ``task_event`` (``unassign``)
  and an ``audit_event``;
* done tasks, submissions, reviews, colleague revisions, UUIDs and
  historical attribution are never touched; no entity is re-activated and
  no participant is recreated.
"""
from alembic import op
import sqlalchemy as sa

revision = "0035_archive_pair_assignments"
down_revision = "0034_colleague_lifecycle"


def upgrade():
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    tables = set(inspector.get_table_names())
    if not {"colleague", "participant"} <= tables:
        return

    # 1. Archive wins for explicitly linked pairs (idempotent repeat of 0034).
    bind.execute(
        sa.text(
            "UPDATE colleague c SET status = 'archived' "
            "FROM participant p "
            "WHERE c.participant_id = p.id "
            "AND p.archived_at IS NOT NULL "
            "AND c.status <> 'archived'"
        )
    )

    # 2. Access rights of archived participants stay revoked.
    if {"api_token", "assignment"} <= tables:
        bind.execute(
            sa.text(
                "UPDATE api_token SET revoked_at = now() "
                "WHERE revoked_at IS NULL AND ("
                " assignment_id IN ("
                "  SELECT a.id FROM assignment a "
                "  JOIN participant p ON p.id = a.participant_id "
                "  WHERE p.archived_at IS NOT NULL) "
                " OR participant_id IN ("
                "  SELECT p.id FROM participant p "
                "  WHERE p.archived_at IS NOT NULL))"
            )
        )
    if "session" in tables:
        bind.execute(
            sa.text(
                "UPDATE session s SET revoked_at = now() "
                "FROM participant p "
                "WHERE s.participant_id = p.id "
                "AND p.archived_at IS NOT NULL "
                "AND s.revoked_at IS NULL"
            )
        )

    # 3. Release active assignments of archived participants and drop their
    #    claim leases, so saved claim fields can never be read as a live
    #    lease after the release (DOG-01.5 R3 alignment).
    if "assignment" in tables:
        assignment_columns = {
            column["name"] for column in inspector.get_columns("assignment")
        }
        if {
            "claimed_at",
            "lease_expires_at",
            "claim_token_id",
            "claim_spec_revision_id",
        } <= assignment_columns:
            bind.execute(
                sa.text(
                    "UPDATE assignment a SET "
                    " claimed_at = NULL, lease_expires_at = NULL, "
                    " claim_token_id = NULL, claim_spec_revision_id = NULL "
                    "FROM participant p "
                    "WHERE p.id = a.participant_id "
                    "AND p.archived_at IS NOT NULL "
                    "AND a.released_at IS NULL AND ("
                    " a.claimed_at IS NOT NULL "
                    " OR a.lease_expires_at IS NOT NULL "
                    " OR a.claim_token_id IS NOT NULL "
                    " OR a.claim_spec_revision_id IS NOT NULL)"
                )
            )
        bind.execute(
            sa.text(
                "UPDATE assignment a SET released_at = now() "
                "FROM participant p "
                "WHERE p.id = a.participant_id "
                "AND p.archived_at IS NOT NULL "
                "AND a.released_at IS NULL"
            )
        )

    # 4. Unfinished tasks of archived participants return to planned with the
    #    lifecycle audit trail. Done tasks and their results are untouched.
    if not {"task", "task_event", "audit_event"} <= tables:
        return
    affected = bind.execute(
        sa.text(
            "SELECT t.id AS task_id, t.project_id, t.state AS from_state, "
            "       t.version AS version_before, p.id AS participant_id "
            "FROM task t "
            "JOIN participant p ON p.id = t.assignee_participant_id "
            "WHERE p.archived_at IS NOT NULL "
            "AND t.state IN ('in_progress', 'in_review')"
        )
    ).mappings().all()
    for row in affected:
        version_after = int(row["version_before"]) + 1
        bind.execute(
            sa.text(
                "UPDATE task SET state = 'planned', "
                "assignee_participant_id = NULL, done_at = NULL, "
                "version = :version_after, updated_at = now() "
                "WHERE id = :task_id"
            ),
            {"version_after": version_after, "task_id": row["task_id"]},
        )
        bind.execute(
            sa.text(
                "INSERT INTO task_event (id, task_id, from_state, to_state, "
                "command, actor_participant_id, at, reason, version_before, "
                "version_after) VALUES (gen_random_uuid(), :task_id, "
                ":from_state, 'planned', 'unassign', :participant_id, now(), "
                "'participant archived (migration 0035)', :version_before, "
                ":version_after)"
            ),
            {
                "task_id": row["task_id"],
                "from_state": row["from_state"],
                "participant_id": row["participant_id"],
                "version_before": row["version_before"],
                "version_after": version_after,
            },
        )
        bind.execute(
            sa.text(
                "INSERT INTO audit_event (id, actor_participant_id, action, "
                "result, target_type, target_id, project_id, reason, details) "
                "VALUES (gen_random_uuid(), NULL, "
                "'task.unassign', 'allow', 'task', :task_uuid, :project_id, "
                "'participant archived (migration 0035)', "
                "jsonb_build_object('migration', '0035_archive_pair_assignments', "
                "'former_assignee', CAST(:participant_id AS uuid)))"
            ),
            {
                "participant_id": row["participant_id"],
                "task_uuid": str(row["task_id"]),
                "project_id": row["project_id"],
            },
        )


def downgrade():
    # Data reconciliation is not reversible: statuses, released assignments
    # and the planned tasks stay as they are. Nothing to do.
    pass
