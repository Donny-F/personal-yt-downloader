"""Add channel column to batches table.

Revision ID: 0003_add_batch_channel
Revises: 0002_add_job_expired_reason
Create Date: 2026-12-09 00:00:00.000000
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import context, op

revision: str = "0003_add_batch_channel"
down_revision: str | Sequence[str] | None = "0002_add_job_expired_reason"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    if not context.is_offline_mode():
        inspector = sa.inspect(op.get_bind())
        existing_cols = {col["name"] for col in inspector.get_columns("batches")}
        if "channel" in existing_cols:
            return

    with op.batch_alter_table("batches") as batch_op:
        batch_op.add_column(sa.Column("channel", sa.String(length=255), nullable=True))


def downgrade() -> None:
    if not context.is_offline_mode():
        inspector = sa.inspect(op.get_bind())
        existing_cols = {col["name"] for col in inspector.get_columns("batches")}
        if "channel" not in existing_cols:
            return

    with op.batch_alter_table("batches", recreate="never") as batch_op:
        batch_op.drop_column("channel")
