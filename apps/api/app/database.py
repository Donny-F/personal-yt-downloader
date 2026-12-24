from __future__ import annotations

from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import Boolean, Column, DateTime, Integer, event, false, inspect, text
from sqlalchemy.engine import Connection, make_url
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.orm import DeclarativeBase

from app.config import settings


class Base(DeclarativeBase):
    pass


def is_sqlite_url(database_url: str) -> bool:
    return make_url(database_url).get_backend_name() == "sqlite"


def get_sqlite_file_path(database_url: str) -> Path | None:
    """Return the filesystem path for a file-backed SQLite URL, or None otherwise."""
    url = make_url(database_url)
    if url.get_backend_name() != "sqlite":
        return None
    db_path = url.database
    if not db_path or db_path == ":memory:" or db_path.startswith("file:") or url.query.get("uri"):
        return None
    return Path(db_path)


def ensure_sqlite_parent_dir(database_url: str) -> Path | None:
    """Create the parent directory for a file-backed SQLite DB before connecting."""
    db_file = get_sqlite_file_path(database_url)
    if db_file is not None:
        db_file.parent.mkdir(parents=True, exist_ok=True)
    return db_file


def create_database_engine(database_url: str) -> AsyncEngine:
    """Build an async SQLAlchemy engine compatible with both SQLite and PostgreSQL.

    SQLite-specific options and pragmas are strictly guarded behind dialect checks
    so switching ``DATABASE_URL`` to ``postgresql+asyncpg://...`` requires zero code edits.
    """
    sqlite = is_sqlite_url(database_url)
    sqlite_file = ensure_sqlite_parent_dir(database_url) if sqlite else None

    engine_kwargs: dict[str, Any] = {
        "future": True,
        "pool_pre_ping": not sqlite,
    }
    if sqlite:
        engine_kwargs["connect_args"] = {
            "timeout": 30,
            "check_same_thread": False,
        }

    created_engine = create_async_engine(database_url, **engine_kwargs)

    if sqlite:
        is_file_db = sqlite_file is not None

        @event.listens_for(created_engine.sync_engine, "connect")
        def _configure_sqlite_connection(dbapi_connection: Any, _connection_record: Any) -> None:
            cursor = dbapi_connection.cursor()
            try:
                cursor.execute("PRAGMA foreign_keys=ON")
                cursor.execute("PRAGMA busy_timeout=5000")
                if is_file_db:
                    cursor.execute("PRAGMA journal_mode=WAL")
                    cursor.execute("PRAGMA synchronous=NORMAL")
            finally:
                cursor.close()

    return created_engine


engine: AsyncEngine = create_database_engine(settings.resolved_database_url)

async_session_factory = async_sessionmaker(
    bind=engine,
    class_=AsyncSession,
    expire_on_commit=False,
)


async def get_db() -> AsyncIterator[AsyncSession]:
    async with async_session_factory() as session:
        yield session


def ensure_schema_columns(connection: Connection) -> None:
    """Backfill additive columns on existing create_all-managed DBs (SQLite & Postgres)."""
    inspector = inspect(connection)
    tables = set(inspector.get_table_names())
    if "jobs" in tables:
        job_columns = {col["name"] for col in inspector.get_columns("jobs")}
        if not {"retry_attempt", "retry_at", "force_download"} <= job_columns:
            operations = Operations(MigrationContext.configure(connection))
            if "force_download" not in job_columns:
                operations.add_column(
                    "jobs", Column("force_download", Boolean(), nullable=False, server_default=false())
                )
            if "retry_attempt" not in job_columns:
                operations.add_column("jobs", Column("retry_attempt", Integer()))
            if "retry_at" not in job_columns:
                operations.add_column("jobs", Column("retry_at", DateTime(timezone=True)))
        if "expired_reason" not in job_columns:
            connection.execute(text("ALTER TABLE jobs ADD COLUMN expired_reason VARCHAR(32)"))
        if "deleted_at" not in job_columns:
            deleted_at_type = (
                "DATETIME" if connection.dialect.name == "sqlite" else "TIMESTAMP WITH TIME ZONE"
            )
            connection.execute(text(f"ALTER TABLE jobs ADD COLUMN deleted_at {deleted_at_type}"))
        connection.execute(
            text("CREATE INDEX IF NOT EXISTS ix_jobs_deleted_at ON jobs (deleted_at)")
        )
    if "batches" in tables:
        batch_columns = {col["name"] for col in inspector.get_columns("batches")}
        if "channel" not in batch_columns:
            connection.execute(text("ALTER TABLE batches ADD COLUMN channel VARCHAR(255)"))
