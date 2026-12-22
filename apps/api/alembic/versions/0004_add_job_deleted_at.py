"""Add deleted_at column to jobs table for undoable history deletion.

Revision ID: 0004_add_job_deleted_at
Revises: 0003_add_batch_channel
Create Date: 2026-12-22 00:00:00.000000
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import context, op

revision: str = "0004_add_job_deleted_at"
down_revision: str | Sequence[str] | None = "0003_add_batch_channel"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    if not context.is_offline_mode():
        inspector = sa.inspect(op.get_bind())
        existing_cols = {col["name"] for col in inspector.get_columns("jobs")}
        if "deleted_at" in existing_cols:
            return

    with op.batch_alter_table("jobs") as batch_op:
        batch_op.add_column(sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True))
        batch_op.create_index("ix_jobs_deleted_at", ["deleted_at"], unique=False)


def downgrade() -> None:
    if not context.is_offline_mode():
        inspector = sa.inspect(op.get_bind())
        existing_cols = {col["name"] for col in inspector.get_columns("jobs")}
        if "deleted_at" not in existing_cols:
            return

    with op.batch_alter_table("jobs", recreate="never") as batch_op:
        batch_op.drop_index("ix_jobs_deleted_at")
        batch_op.drop_column("deleted_at")
