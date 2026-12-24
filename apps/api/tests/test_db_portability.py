from __future__ import annotations

import io
from pathlib import Path

import pytest
from alembic.config import Config
from sqlalchemy import text
from sqlalchemy.dialects import postgresql, sqlite
from sqlalchemy.schema import CreateIndex, CreateTable

from alembic import command
from app import models  # noqa: F401 - ensure all ORM tables are registered
from app.config import API_DIR, resolve_database_url
from app.database import Base, create_database_engine, is_sqlite_url


def _make_alembic_config(db_url: str, stdout: io.StringIO | None = None) -> Config:
    cfg = Config(str(API_DIR / "alembic.ini"), stdout=stdout)
    cfg.set_main_option("script_location", str(API_DIR / "alembic"))
    cfg.attributes["db_url"] = db_url
    return cfg


def test_resolve_database_url_normalizes_relative_sqlite_only(tmp_path: Path) -> None:
    rel_sqlite = "sqlite+aiosqlite:///./storage/yt_downloader.db"
    resolved = resolve_database_url(rel_sqlite, base_dir=tmp_path)
    expected_path = (tmp_path / "storage" / "yt_downloader.db").resolve().as_posix()
    assert resolved == f"sqlite+aiosqlite:///{expected_path}"

    memory_url = "sqlite+aiosqlite:///:memory:"
    assert resolve_database_url(memory_url, base_dir=tmp_path) == memory_url

    abs_db = (tmp_path / "custom.db").resolve().as_posix()
    abs_url = f"sqlite+aiosqlite:///{abs_db}"
    assert resolve_database_url(abs_url, base_dir=tmp_path) == abs_url

    pg_url = "postgresql+asyncpg://ytdl:ytdl_password@localhost:5432/yt_downloader"
    assert resolve_database_url(pg_url, base_dir=tmp_path) == pg_url


@pytest.mark.asyncio
async def test_create_database_engine_configures_sqlite_pragmas(tmp_path: Path) -> None:
    db_file = tmp_path / "nested" / "yt_downloader.db"
    db_url = f"sqlite+aiosqlite:///{db_file.as_posix()}"

    assert is_sqlite_url(db_url)
    engine = create_database_engine(db_url)
    try:
        assert db_file.parent.is_dir()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
            fk = (await conn.execute(text("PRAGMA foreign_keys"))).scalar_one()
            journal_mode = (await conn.execute(text("PRAGMA journal_mode"))).scalar_one()
            busy_timeout = (await conn.execute(text("PRAGMA busy_timeout"))).scalar_one()

        assert fk == 1
        assert str(journal_mode).lower() == "wal"
        assert busy_timeout == 5000
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_create_database_engine_supports_postgresql_url() -> None:
    pg_url = "postgresql+asyncpg://ytdl:ytdl_password@localhost:5432/yt_downloader"

    assert not is_sqlite_url(pg_url)
    engine = create_database_engine(pg_url)
    try:
        assert engine.dialect.name == "postgresql"
        assert engine.pool._pre_ping is True
    finally:
        await engine.dispose()


def test_orm_ddl_compiles_for_both_sqlite_and_postgresql() -> None:
    """Guardrail: every ORM table and index must compile cleanly on both SQLite and PostgreSQL."""
    sqlite_dialect = sqlite.dialect()
    pg_dialect = postgresql.dialect()

    sqlite_ddls: list[str] = []
    pg_ddls: list[str] = []

    for table in Base.metadata.sorted_tables:
        sqlite_ddls.append(str(CreateTable(table).compile(dialect=sqlite_dialect)))
        pg_ddls.append(str(CreateTable(table).compile(dialect=pg_dialect)))
        for index in table.indexes:
            sqlite_ddls.append(str(CreateIndex(index).compile(dialect=sqlite_dialect)))
            pg_ddls.append(str(CreateIndex(index).compile(dialect=pg_dialect)))

    sqlite_sql = "\n".join(sqlite_ddls)
    pg_sql = "\n".join(pg_ddls)

    for table_name in ("media_cache", "batches", "jobs"):
        assert f"CREATE TABLE {table_name}" in sqlite_sql
        assert f"CREATE TABLE {table_name}" in pg_sql

    # JSONType must stay JSON on SQLite and JSONB on PostgreSQL
    assert "payload JSON NOT NULL" in sqlite_sql
    assert "payload JSONB NOT NULL" in pg_sql


@pytest.mark.parametrize(
    ("db_url", "expected_json_type"),
    [
        ("sqlite+aiosqlite:///:memory:", "payload JSON NOT NULL"),
        (
            "postgresql+asyncpg://ytdl:ytdl_password@localhost:5432/yt_downloader",
            "payload JSONB NOT NULL",
        ),
    ],
)
def test_alembic_migrations_compile_offline_for_both_dialects(
    db_url: str,
    expected_json_type: str,
) -> None:
    """Guardrail: Alembic upgrade/downgrade must generate valid SQL for SQLite and PostgreSQL."""
    up_buf = io.StringIO()
    command.upgrade(_make_alembic_config(db_url, stdout=up_buf), "head", sql=True)
    up_sql = up_buf.getvalue()

    assert "CREATE TABLE media_cache" in up_sql
    assert "CREATE TABLE batches" in up_sql
    assert "CREATE TABLE jobs" in up_sql
    assert "expired_reason" in up_sql
    assert "force_download" in up_sql
    assert "channel" in up_sql
    assert expected_json_type in up_sql

    down_buf = io.StringIO()
    command.downgrade(_make_alembic_config(db_url, stdout=down_buf), "head:base", sql=True)
    down_sql = down_buf.getvalue()

    assert "DROP TABLE jobs" in down_sql
    assert "DROP TABLE batches" in down_sql
    assert "DROP TABLE media_cache" in down_sql


def test_alembic_migrations_run_online_against_sqlite_file(tmp_path: Path) -> None:
    """Verify full Alembic upgrade -> downgrade -> upgrade cycle against a real SQLite DB file."""
    db_file = tmp_path / "alembic_test" / "yt_downloader.db"
    db_url = f"sqlite+aiosqlite:///{db_file.as_posix()}"

    command.upgrade(_make_alembic_config(db_url), "head")
    assert db_file.is_file()

    command.downgrade(_make_alembic_config(db_url), "base")
    command.upgrade(_make_alembic_config(db_url), "head")


def test_ensure_schema_columns_backfills_legacy_db_and_alembic_stays_idempotent(
    tmp_path: Path,
) -> None:
    """Verify startup backfill adds expired_reason on 0001 DBs without breaking later Alembic upgrades."""
    import asyncio

    from app.database import ensure_schema_columns

    db_file = tmp_path / "legacy_test" / "yt_downloader.db"
    db_url = f"sqlite+aiosqlite:///{db_file.as_posix()}"

    command.upgrade(_make_alembic_config(db_url), "0001_initial_schema")

    async def _backfill_and_verify() -> None:
        engine = create_database_engine(db_url)
        try:
            async with engine.begin() as conn:
                await conn.run_sync(ensure_schema_columns)
                cols = (await conn.execute(text("PRAGMA table_info(jobs)"))).fetchall()
                col_names = {row[1] for row in cols}
                assert "expired_reason" in col_names
                assert "force_download" in col_names
                batch_cols = (await conn.execute(text("PRAGMA table_info(batches)"))).fetchall()
                batch_col_names = {row[1] for row in batch_cols}
                assert "channel" in batch_col_names
        finally:
            await engine.dispose()

    asyncio.run(_backfill_and_verify())

    # Running Alembic upgrade to head after startup backfill must succeed cleanly
    command.upgrade(_make_alembic_config(db_url), "head")


def test_grouped_history_queries_compile_for_both_sqlite_and_postgresql() -> None:
    """Guardrail: grouped history pagination & preview queries must compile on SQLite and Postgres."""
    from sqlalchemy import or_

    from app.models import Batch, Job
    from app.routers.history import (
        build_grouped_history_queries,
        build_history_batch_jobs_query,
    )

    filters = [
        Job.media_type == "mp3",
        or_(Job.title.ilike("%test%"), Batch.title.ilike("%test%")),
    ]
    totals_stmt, page_stmt = build_grouped_history_queries(
        filters,
        needs_batch_join=True,
        limit=15,
        offset=30,
    )
    preview_stmt = build_history_batch_jobs_query(
        ["batch1", "batch2"],
        filters,
        needs_batch_join=True,
    )

    for dialect in (sqlite.dialect(), postgresql.dialect()):
        totals_sql = str(totals_stmt.compile(dialect=dialect))
        page_sql = str(page_stmt.compile(dialect=dialect))
        preview_sql = str(preview_stmt.compile(dialect=dialect))

        assert "GROUP BY" in totals_sql
        assert "GROUP BY" in page_sql
        assert "LIMIT" in page_sql
        assert "OFFSET" in page_sql
        assert "ORDER BY" in preview_sql
        assert "LIMIT" not in preview_sql

