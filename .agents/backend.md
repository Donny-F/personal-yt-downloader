# Backend

`apps/api` uses FastAPI, async SQLAlchemy, and Alembic. Python dependencies are managed with `uv`. Media downloads use `yt-dlp` and conversions use `ffmpeg`.

## Verification

Run the tests for the changed behavior from `apps/api` with `uv run --frozen python -m pytest` followed by the relevant test paths:

- API routes, queue scheduling, and worker behavior: `tests/test_api.py`.
- YouTube parsing and media utilities: `tests/test_youtube_utils.py`.

For database changes, apply the database verification requirements listed in the root instructions as well.
