# Project Agent Guidelines

## Branch, Test, and Merge Workflow
1. **Discussion only:** If the user asks for an opinion or says to wait, discuss the approach and wait for approval before editing.
2. **New issue:** Start from up-to-date `main` and create a dedicated branch (e.g. `fix/<issue>`). Never commit directly to `main`. Preserve unrelated local changes.
3. **Implement and push:** Verify the change, commit only the relevant files, and push the branch to GitHub. Report the branch, checks, and how to test locally (`start.bat` on Windows).
4. **Wait for user testing:** Leave the branch checked out. For feedback on the same issue, update that branch, verify, push, and wait again.
5. **Explicit approval only:** Create a PR or merge only when the user explicitly requests that action for the current branch. “Looks good” alone is not approval. On “PR and merge,” open the PR against `main`, merge it, confirm GitHub reports it merged, then switch back to `main` and fast-forward to `origin/main`.

## UI Component Policy (Strict)
- Always use **shadcn/ui** components (`apps/web/src/components/ui/*`) for all UI controls, dialogs, cards, badges, tabs, progress bars, tables, selects, switches, checkboxes, alerts, tooltips, skeletons, and notifications.
- Do **not** build custom HTML/Tailwind primitives manually when an equivalent shadcn/ui component exists. Install additional shadcn components via `pnpm --filter web dlx shadcn@latest add <component>` whenever needed.
- Only create custom UI components when the required interaction/design pattern does not exist in shadcn/ui (and compose shadcn primitives inside them whenever possible).

## Database Compatibility Policy (SQLite + PostgreSQL)
- **Keep the backend dual-compatible at all times.** Local development defaults to **SQLite** (`sqlite+aiosqlite:///./storage/yt_downloader.db`), while **PostgreSQL** (`postgresql+asyncpg://...`) must always remain a zero-code-change swap via `DATABASE_URL` for future deployment.
- Keep **both** `aiosqlite` and `asyncpg` in `apps/api/pyproject.toml` runtime dependencies, and keep `docker-compose.yml` working for optional local PostgreSQL testing.
- Write **portable SQLAlchemy ORM & Alembic code only**:
  - Avoid raw dialect-specific SQL (`sqlite`-only or `postgresql`-only syntax).
  - Use `JSONType` (`JSONB().with_variant(JSON(), "sqlite")`) for JSON columns in models and migrations.
  - Wrap stored/read `DateTime` values with `ensure_utc()` before comparing with `utcnow()` (SQLite returns naive datetimes).
  - Use Alembic's `op.batch_alter_table(...)` (with `render_as_batch` enabled for SQLite in `apps/api/alembic/env.py`) whenever altering existing columns or constraints.
  - Guard any SQLite-specific engine options or `PRAGMA` statements strictly behind `is_sqlite_url(...)` in `apps/api/app/database.py`.
- Whenever changing models, `database.py`, or Alembic migrations, verify `apps/api/tests/test_db_portability.py` passes (it compiles ORM DDL and Alembic migrations for **both** SQLite and PostgreSQL without needing Docker).

## Stack & Commands
- **Monorepo:** Turborepo + `pnpm`
- **Frontend:** `apps/web` (Next.js App Router, TypeScript, Tailwind CSS, shadcn/ui)
- **Backend:** `apps/api` (FastAPI, Python managed with `uv`, SQLAlchemy async + Alembic, `yt-dlp`, `ffmpeg`)
- **Database:** SQLite by default (`./storage/yt_downloader.db`, no Docker needed); PostgreSQL supported as a drop-in swap via `DATABASE_URL` (optional local Docker via `pnpm db:up`)
- **Dev:** `pnpm dev` runs both `apps/web` and `apps/api` natively.
