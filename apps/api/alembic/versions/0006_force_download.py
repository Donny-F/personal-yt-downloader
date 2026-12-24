"""Keep forced downloads fresh across retries and restarts."""
from __future__ import annotations

import sqlalchemy as sa

from alembic import context, op

revision = "0006_force_download"
down_revision = "0005_job_retries"
branch_labels = None
depends_on = None


def upgrade() -> None:
    if not context.is_offline_mode():
        columns = sa.inspect(op.get_bind()).get_columns("jobs")
        if any(col["name"] == "force_download" for col in columns):
            return
    op.add_column(
        "jobs", sa.Column("force_download", sa.Boolean(), nullable=False, server_default=sa.false())
    )


def downgrade() -> None:
    with op.batch_alter_table("jobs", recreate="never") as batch_op:
        batch_op.drop_column("force_download")
