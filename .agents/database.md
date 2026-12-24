# Database compatibility

## Supported databases

- Keep SQLite (`sqlite+aiosqlite:///./storage/yt_downloader.db`) as the local default without Docker. PostgreSQL (`postgresql+asyncpg://...`) must work by changing only `DATABASE_URL`.
- Keep both `aiosqlite` and `asyncpg` as runtime dependencies in `apps/api/pyproject.toml`. Keep `docker-compose.yml` working for optional local PostgreSQL testing with `pnpm db:up`.

## ORM and migrations

- Use portable SQLAlchemy ORM and Alembic operations. Avoid dialect-specific raw SQL.
- Use `JSONType` (`JSONB().with_variant(JSON(), "sqlite")`) for JSON columns in models and migrations.
- Wrap stored or retrieved `DateTime` values with `ensure_utc()` before comparing them with `utcnow()`. SQLite returns naive datetimes.
- Use `op.batch_alter_table(...)` when altering existing columns or constraints. Keep `render_as_batch` enabled for SQLite in `apps/api/alembic/env.py`.
- Guard SQLite-only engine options and `PRAGMA` statements behind `is_sqlite_url(...)` in `apps/api/app/database.py`.

## Verification

When changing models, `database.py`, or Alembic migrations, run `uv run --frozen python -m pytest tests/test_db_portability.py` from `apps/api`. It checks ORM DDL and migrations for both databases without Docker.
