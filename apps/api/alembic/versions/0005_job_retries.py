"""Track the automatic retry budget and scheduled retry time for jobs."""
from __future__ import annotations

import sqlalchemy as sa

from alembic import context, op

revision = "0005_job_retries"
down_revision = "0004_add_job_deleted_at"
branch_labels = None
depends_on = None


def upgrade() -> None:
    existing = set()
    if not context.is_offline_mode():
        existing = {col["name"] for col in sa.inspect(op.get_bind()).get_columns("jobs")}
    with op.batch_alter_table("jobs") as batch_op:
        if "retry_attempt" not in existing:
            batch_op.add_column(sa.Column("retry_attempt", sa.Integer(), nullable=True))
        if "retry_at" not in existing:
            batch_op.add_column(sa.Column("retry_at", sa.DateTime(timezone=True), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("jobs", recreate="never") as batch_op:
        batch_op.drop_column("retry_at")
        batch_op.drop_column("retry_attempt")
