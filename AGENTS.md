# Project Agent Guidelines

## UI Component Policy (Strict)
- Always use **shadcn/ui** components (`apps/web/src/components/ui/*`) for all UI controls, dialogs, cards, badges, tabs, progress bars, tables, selects, switches, checkboxes, alerts, tooltips, skeletons, and notifications.
- Do **not** build custom HTML/Tailwind primitives manually when an equivalent shadcn/ui component exists. Install additional shadcn components via `pnpm --filter web dlx shadcn@latest add <component>` whenever needed.
- Only create custom UI components when the required interaction/design pattern does not exist in shadcn/ui (and compose shadcn primitives inside them whenever possible).

## Stack & Commands
- **Monorepo:** Turborepo + `pnpm`
- **Frontend:** `apps/web` (Next.js App Router, TypeScript, Tailwind CSS, shadcn/ui)
- **Backend:** `apps/api` (FastAPI, Python managed with `uv`, SQLAlchemy async + Alembic, `yt-dlp`, `ffmpeg`)
- **Database:** PostgreSQL via `docker-compose.yml` (`pnpm db:up`)
- **Dev:** `pnpm dev` runs both `apps/web` and `apps/api` natively.
