from __future__ import annotations

import asyncio
from logging.config import fileConfig

from sqlalchemy import pool
from sqlalchemy.engine import Connection
from sqlalchemy.ext.asyncio import async_engine_from_config

from alembic import context
from app import models  # noqa: F401 - register ORM models on Base.metadata
from app.config import REPO_ROOT, resolve_database_url, settings
from app.database import Base, ensure_sqlite_parent_dir, is_sqlite_url

config = context.config

if config.config_file_name is not None:
    fileConfig(config.config_file_name)


def _get_target_url() -> str:
    x_args = context.get_x_argument(as_dictionary=True)
    override = config.attributes.get("db_url") or x_args.get("db_url")
    if isinstance(override, str) and override.strip():
        return resolve_database_url(override.strip(), REPO_ROOT)
    return settings.resolved_database_url


target_url = _get_target_url()
config.set_main_option("sqlalchemy.url", target_url.replace("%", "%%"))

target_metadata = Base.metadata


def run_migrations_offline() -> None:
    """Run migrations in 'offline' mode (supports both SQLite and PostgreSQL DDL)."""
    url = config.get_main_option("sqlalchemy.url") or target_url
    context.configure(
        url=url,
        target_metadata=target_metadata,
        literal_binds=True,
        render_as_batch=is_sqlite_url(url),
        output_buffer=config.stdout,
        dialect_opts={"paramstyle": "named"},
    )

    with context.begin_transaction():
        context.run_migrations()


def do_run_migrations(connection: Connection) -> None:
    # render_as_batch enables portable ALTER TABLE migrations on SQLite without affecting Postgres.
    context.configure(
        connection=connection,
        target_metadata=target_metadata,
        render_as_batch=connection.dialect.name == "sqlite",
    )

    with context.begin_transaction():
        context.run_migrations()


async def run_async_migrations() -> None:
    """Run migrations in 'online' mode using an async engine."""
    url = config.get_main_option("sqlalchemy.url") or target_url
    ensure_sqlite_parent_dir(url)

    connectable = async_engine_from_config(
        config.get_section(config.config_ini_section, {}),
        prefix="sqlalchemy.",
        poolclass=pool.NullPool,
    )

    async with connectable.connect() as connection:
        await connection.run_sync(do_run_migrations)

    await connectable.dispose()


def run_migrations_online() -> None:
    asyncio.run(run_async_migrations())


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
