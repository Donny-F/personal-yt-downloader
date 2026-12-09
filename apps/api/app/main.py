from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app import (
    database,
    models,  # noqa: F401 - register ORM models before create_all
)
from app.config import settings
from app.routers import batches, downloads, history, info
from app.services.worker import worker_manager
from app.services.youtube import ffmpeg_available, get_yt_dlp_version

logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    worker_manager.ensure_storage_dirs()
    async with database.engine.begin() as conn:
        await conn.run_sync(database.Base.metadata.create_all)
        await conn.run_sync(database.ensure_schema_columns)

    await worker_manager.start()
    try:
        yield
    finally:
        await worker_manager.stop()


def create_app() -> FastAPI:
    app = FastAPI(
        title="YouTube Downloader API",
        version="0.1.0",
        lifespan=lifespan,
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origin_list,
        allow_origin_regex=settings.cors_origin_regex,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["Content-Disposition"],
    )

    @app.get("/health", tags=["health"])
    async def health_check() -> dict[str, object]:
        next_cleanup = worker_manager.next_cleanup_at
        return {
            "status": "ok",
            "ffmpeg": ffmpeg_available(),
            "yt_dlp_version": get_yt_dlp_version(),
            "cleanup_interval_seconds": worker_manager.get_cleanup_interval_seconds(),
            "next_cleanup_at": next_cleanup.isoformat() if next_cleanup is not None else None,
        }

    app.include_router(info.router)
    app.include_router(downloads.router)
    app.include_router(batches.router)
    app.include_router(history.router)

    return app


app = create_app()
