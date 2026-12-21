"""Explicit provider protocols and persisted authentication method."""
import sqlalchemy as sa
from alembic import op

revision = "0027_provider_auth"
down_revision = "0026_diagnostics"


def upgrade():
    op.drop_constraint("ck_model_provider_kind", "model_provider", type_="check")
    op.create_check_constraint("ck_model_provider_kind", "model_provider",
        "kind IN ('openai_compatible','openai_responses','anthropic_messages','chatgpt_plan')")
    if sa.inspect(op.get_bind()).has_table("siwc_instance"):
        # A safe rollback retains the wider column, auth check and host identity.
        return
    op.alter_column("model_provider", "api_key_encrypted", type_=sa.Text())
    op.add_column("model_provider", sa.Column("auth_method", sa.String(16), sa.Computed(
        "CASE WHEN kind='chatgpt_plan' THEN 'siwc' WHEN api_key_encrypted IS NULL THEN 'none' ELSE 'api_key' END")))
    op.create_check_constraint("ck_provider_auth", "model_provider",
        "(kind='openai_compatible' OR (kind='chatgpt_plan') = (api_key_encrypted IS NULL))")
    op.execute("CREATE TABLE siwc_instance (singleton boolean PRIMARY KEY CHECK(singleton), host_id uuid NOT NULL)")
    op.execute("INSERT INTO siwc_instance VALUES (true, gen_random_uuid())")


def downgrade():
    if op.get_bind().scalar(sa.text(
        "SELECT EXISTS(SELECT 1 FROM model_provider WHERE kind IN ('openai_responses','anthropic_messages'))"
    )):
        raise RuntimeError("Existing providers require the new protocols")
    op.drop_constraint("ck_model_provider_kind", "model_provider", type_="check")
    op.create_check_constraint("ck_model_provider_kind", "model_provider",
                               "kind IN ('openai_compatible', 'chatgpt_plan')")
