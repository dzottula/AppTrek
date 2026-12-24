"""Pin the secretary generation and immutable document proposal."""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB

revision = "0033_document_proposals"
down_revision = "0032_role_assignments"


def upgrade():
    op.add_column("colleague_run", sa.Column("secretary_version", sa.Integer()))
    op.add_column("proposal", sa.Column("document_change", JSONB()))
    op.execute("""CREATE FUNCTION protect_document_proposal() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.document_change IS NOT NULL AND
        (OLD.document_change,OLD.discussion_id,OLD.title,OLD.body,OLD.created_by)
        IS DISTINCT FROM (NEW.document_change,NEW.discussion_id,NEW.title,NEW.body,NEW.created_by)
      THEN RAISE EXCEPTION 'immutable proposal'; END IF;
      RETURN NEW;
    END $$""")
    op.execute("CREATE TRIGGER immutable_document BEFORE UPDATE ON proposal FOR EACH ROW EXECUTE FUNCTION protect_document_proposal()")


def downgrade():
    op.execute("LOCK TABLE proposal, colleague_run IN ACCESS EXCLUSIVE MODE")
    if op.get_bind().scalar(sa.text("select exists(select 1 from proposal) or exists(select 1 from colleague_run)")):
        raise RuntimeError("Restore the compatible snapshot")
    op.execute("DROP TRIGGER immutable_document ON proposal")
    op.execute("DROP FUNCTION protect_document_proposal()")
    op.drop_column("proposal","document_change")
    op.drop_column("colleague_run","secretary_version")
