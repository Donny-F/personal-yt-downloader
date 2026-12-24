# Git naming

## Branches

Use `<type>/<short-description>` in lowercase kebab-case, e.g. `fix/queue-retry-priority` or `docs/git-naming`. Choose the type that describes the primary change.

## Commit subjects and PR titles

Use `<type>(<scope>): <imperative description>`. Both type and scope are required and lowercase.

- Start the description with a verb such as `add`, `fix`, `remove`, `update`, or `simplify`. Preserve names such as YouTube, FFmpeg, and SQLite.
- Describe one primary change. Put secondary details in the body.
- Aim for 60 characters or fewer, including the prefix. Never exceed 72. Omit emojis and trailing periods.
- Example: `fix(queue): prioritize ready retries over new downloads`.

## Types

- `feat`: new functionality; `fix`: bug correction; `perf`: performance improvement.
- `refactor`: restructure without changing behavior; `style`: visual changes only.
- `docs`: documentation or agent instructions; `test`: tests only.
- `build`: builds or packaging; `ci`: automation and GitHub Actions; `chore`: other maintenance.

## Scopes

Choose the most specific area affected, even when the change spans both frontend and backend.

- `queue`: scheduling, progress, retries; `history`: past downloads and deletion.
- `download`: media transfer and conversion; `playlist`: playlist processing; `inspector`: URL inspection and metadata.
- `ui`: shared interface and appearance; `launcher`: startup scripts and terminal UI.
- `database`: storage, models, migrations; `release`: packaging and distribution.
- `agents`: agent instructions; `readme`: README documentation.
- `web` or `api`: general frontend or backend work; `repo`: repository-wide maintenance.
