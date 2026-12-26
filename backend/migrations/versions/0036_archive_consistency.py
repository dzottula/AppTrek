"""Close reverse archive mismatches and clear legacy leases on released work.

Existing installations may already have run 0035. Never revive access or
replace historical rows. A task event requires a participant FK, while the
audit record identifies a system correction and records the former assignee.
"""
from alembic import op
import sqlalchemy as sa

revision = "0036_archive_consistency"
down_revision = "0035_archive_pair_assignments"


def upgrade():
    db = op.get_bind()
    # Do not silently remove a protected role if the legacy data conflicts.
    if db.scalar(sa.text("""
        SELECT EXISTS (
            SELECT 1 FROM colleague c JOIN participant p ON p.id=c.participant_id
            WHERE c.status='archived' AND p.archived_at IS NULL
              AND (c.role='system_secretary' OR EXISTS (
                  SELECT 1 FROM project WHERE lead_id=p.id AND status='active'
              ))
        )
    """)):
        raise RuntimeError("Transfer the protected colleague role before archive reconciliation")

    db.execute(sa.text("""
        UPDATE participant p SET archived_at=now()
        FROM colleague c WHERE c.participant_id=p.id AND c.status='archived'
          AND p.archived_at IS NULL
    """))
    db.execute(sa.text("""
        UPDATE colleague c SET status='archived'
        FROM participant p WHERE p.id=c.participant_id AND p.archived_at IS NOT NULL
          AND c.status<>'archived'
    """))
    db.execute(sa.text("""
        UPDATE session s SET revoked_at=now()
        FROM participant p WHERE p.id=s.participant_id AND p.archived_at IS NOT NULL
          AND s.revoked_at IS NULL
    """))
    db.execute(sa.text("""
        UPDATE api_token k SET revoked_at=now()
        WHERE k.revoked_at IS NULL AND (
            k.participant_id IN (SELECT id FROM participant WHERE archived_at IS NOT NULL)
            OR k.assignment_id IN (
                SELECT a.id FROM assignment a JOIN participant p ON p.id=a.participant_id
                WHERE p.archived_at IS NOT NULL
            )
        )
    """))
    db.execute(sa.text("""
        UPDATE assignment a
        SET released_at=COALESCE(a.released_at, now()), claimed_at=NULL,
            lease_expires_at=NULL, claim_token_id=NULL, claim_spec_revision_id=NULL
        FROM participant p WHERE p.id=a.participant_id AND p.archived_at IS NOT NULL
          AND (a.released_at IS NULL OR a.claimed_at IS NOT NULL
               OR a.lease_expires_at IS NOT NULL OR a.claim_token_id IS NOT NULL
               OR a.claim_spec_revision_id IS NOT NULL)
    """))
    db.execute(sa.text("""
        WITH affected AS (
            SELECT t.id, t.state, t.assignee_participant_id AS former
            FROM task t JOIN participant p ON p.id=t.assignee_participant_id
            WHERE p.archived_at IS NOT NULL AND t.state IN ('in_progress','in_review')
            FOR UPDATE OF t
        ), changed AS (
            UPDATE task t SET state='planned', assignee_participant_id=NULL,
                done_at=NULL, version=t.version+1, updated_at=now()
            FROM affected a WHERE t.id=a.id
            RETURNING t.id, t.project_id, t.version, a.state, a.former
        ), events AS (
            INSERT INTO task_event (id, task_id, from_state, to_state, command,
                actor_participant_id, at, reason, version_before, version_after)
            SELECT gen_random_uuid(), id, state, 'planned', 'unassign', former, now(),
                'participant archived (migration 0036)', version-1, version
            FROM changed
        )
        INSERT INTO audit_event (id, action, result, target_type, target_id,
            project_id, reason, details)
        SELECT gen_random_uuid(), 'task.unassign', 'allow', 'task', id::text,
            project_id, 'participant archived (migration 0036)',
            jsonb_build_object('migration','0036_archive_consistency','former_assignee',former)
        FROM changed
    """))


def downgrade():
    # Downgrading the schema cannot restore credentials or assignments.
    pass
