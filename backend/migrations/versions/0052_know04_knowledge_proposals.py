"""KNOW-04 stage 2: knowledge proposals v2 and the ``deferred`` status.

Revision ID: 0052_know04_knowledge_proposals
Revises: 0051_know04_secretary_channel
Create Date: 2026-12-31

The whole agreeable subject of a v2 knowledge proposal lives in the existing
``proposal.document_change`` JSONB (protected by the ``immutable_document``
trigger from 0033), so no new columns are needed. ``ck_proposal_status`` is
rebuilt to allow the new ``deferred`` status (KNOW-04.1 answer В3): a deferred
proposal is neither accepted nor rejected and can be reopened. The provisional
revision id may be renumbered when the parallel MGT-02 migration is integrated.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0052_know04_knowledge_proposals"
down_revision: str | None = "0051_know04_secretary_channel"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_OLD_CHECK = "status IN ('open', 'accepted', 'rejected')"
_NEW_CHECK = "status IN ('open', 'accepted', 'rejected', 'deferred')"


def upgrade() -> None:
    checks = {
        check["name"]
        for check in sa.inspect(op.get_bind()).get_check_constraints("proposal")
    }
    if "ck_proposal_status" not in checks:
        return
    op.drop_constraint("ck_proposal_status", "proposal", type_="check")
    op.create_check_constraint("ck_proposal_status", "proposal", _NEW_CHECK)


def downgrade() -> None:
    bind = op.get_bind()
    guarded = bind.scalar(
        sa.text(
            "SELECT 1 FROM proposal "
            "WHERE status = 'deferred' OR document_change->>'v' = '2' LIMIT 1"
        )
    )
    if guarded:
        raise RuntimeError(
            "Cannot downgrade while deferred or v2 knowledge proposals exist"
        )
    checks = {
        check["name"]
        for check in sa.inspect(bind).get_check_constraints("proposal")
    }
    if "ck_proposal_status" not in checks:
        return
    op.drop_constraint("ck_proposal_status", "proposal", type_="check")
    op.create_check_constraint("ck_proposal_status", "proposal", _OLD_CHECK)
