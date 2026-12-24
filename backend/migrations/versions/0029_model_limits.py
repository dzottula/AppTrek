"""Model limits: the declared context maximum and the per-model answer ceiling.

``context_window`` stays the size chosen for the model. ``context_window_declared``
is the maximum reported by the provider or entered by hand; NULL means it is
unknown and is never replaced by a default. ``max_output_tokens`` caps the answer
per model; NULL defers to the provider ceiling. Idempotent like 0026: every step
checks the live schema first.
"""
from alembic import op
import sqlalchemy as sa

revision = "0029_model_limits"
down_revision = "0028_merge_providers_colleagues"

DECLARED = "context_window_declared"
OUTPUT = "max_output_tokens"
CHECKS = {
    "ck_model_config_context_declared_positive": f"{DECLARED} > 0",
    "ck_model_config_max_output_positive": f"{OUTPUT} > 0",
}


def _columns(inspector):
    return {column["name"] for column in inspector.get_columns("model_config")}


def _checks(inspector):
    return {constraint["name"] for constraint in inspector.get_check_constraints("model_config")}


def upgrade():
    inspector = sa.inspect(op.get_bind())
    columns = _columns(inspector)
    if DECLARED not in columns:
        op.add_column("model_config", sa.Column(DECLARED, sa.Integer(), nullable=True))
    if OUTPUT not in columns:
        op.add_column("model_config", sa.Column(OUTPUT, sa.Integer(), nullable=True))
    present = _checks(inspector)
    for name, condition in CHECKS.items():
        if name not in present:
            op.create_check_constraint(name, "model_config", condition)


def downgrade():
    inspector = sa.inspect(op.get_bind())
    for name in CHECKS:
        if name in _checks(inspector):
            op.drop_constraint(name, "model_config", type_="check")
    for name in (OUTPUT, DECLARED):
        if name in _columns(inspector):
            op.drop_column("model_config", name)
