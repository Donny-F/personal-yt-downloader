"""Add expired_reason column to jobs table.

Revision ID: 0002_add_job_expired_reason
Revises: 0001_initial_schema
Create Date: 2026-12-09 00:00:00.000000
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import context, op

revision: str = "0002_add_job_expired_reason"
down_revision: str | Sequence[str] | None = "0001_initial_schema"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    if not context.is_offline_mode():
        inspector = sa.inspect(op.get_bind())
        existing_cols = {col["name"] for col in inspector.get_columns("jobs")}
        if "expired_reason" in existing_cols:
            return

    with op.batch_alter_table("jobs") as batch_op:
        batch_op.add_column(sa.Column("expired_reason", sa.String(length=32), nullable=True))


def downgrade() -> None:
    if not context.is_offline_mode():
        inspector = sa.inspect(op.get_bind())
        existing_cols = {col["name"] for col in inspector.get_columns("jobs")}
        if "expired_reason" not in existing_cols:
            return

    with op.batch_alter_table("jobs", recreate="never") as batch_op:
        batch_op.drop_column("expired_reason")
