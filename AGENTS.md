# Project Agent Guidelines

This personal YouTube downloader uses a pnpm/Turborepo monorepo. `pnpm dev` starts the web app and API natively. On Windows, use `start.bat` to test the app through its launcher.

**Never commit directly to `main`. Create a PR or merge only when the user explicitly requests that action for the current branch.**

## Required instructions

Read all applicable files before starting work. For changes spanning multiple areas, combine the relevant instructions.

- [Workflow](.agents/workflow.md) — before making changes, pushing, opening a PR, or merging.
- [Git naming](.agents/naming.md) — when naming a branch, writing a commit subject, or creating or editing a PR title.
- [Writing instructions](.agents/instructions.md) — when creating, editing, moving, or removing agent instructions.
- [Frontend](.agents/frontend.md) — when changing the web app or its UI components.
- [Backend](.agents/backend.md) — when changing API routes, workers, media processing, or Python dependencies.
- [Database](.agents/database.md) — when changing persistence, models, queries, migrations, or database configuration and dependencies.
