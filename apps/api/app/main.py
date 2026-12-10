from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from app import (
    database,
    models,  # noqa: F401 - register ORM models before create_all
)
from app.config import settings
from app.routers import batches, downloads, history, info
from app.services.system_info import detect_local_lan_ipv4, ytdlp_update_checker
from app.services.worker import worker_manager
from app.services.youtube import ffmpeg_available, get_yt_dlp_version

logger = logging.getLogger(__name__)

_API_RESERVED_PREFIXES = ("api", "health", "docs", "redoc", "openapi.json")


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    worker_manager.ensure_storage_dirs()
    async with database.engine.begin() as conn:
        await conn.run_sync(database.Base.metadata.create_all)
        await conn.run_sync(database.ensure_schema_columns)

    await worker_manager.start()
    ytdlp_update_checker.start()
    try:
        yield
    finally:
        await ytdlp_update_checker.stop()
        await worker_manager.stop()


def _mount_static_ui(app: FastAPI, web_dist: Path) -> None:
    web_root = web_dist.resolve()
    next_assets_dir = web_root / "_next"
    if next_assets_dir.is_dir():
        app.mount("/_next", StaticFiles(directory=next_assets_dir), name="web-next-assets")

    index_file = web_root / "index.html"
    not_found_file = web_root / "404.html"

    def _html_response(path: Path, *, status_code: int = 200) -> FileResponse:
        return FileResponse(
            path,
            status_code=status_code,
            media_type="text/html; charset=utf-8",
            headers={"Cache-Control": "no-cache"},
        )

    @app.get("/", include_in_schema=False)
    async def serve_index() -> FileResponse:
        return _html_response(index_file)

    @app.get("/{full_path:path}", include_in_schema=False)
    async def serve_static_or_spa(full_path: str) -> FileResponse:
        clean = full_path.strip("/")
        first_segment = clean.split("/", 1)[0]
        if first_segment in _API_RESERVED_PREFIXES:
            raise HTTPException(status_code=404, detail="Not Found")

        if not clean:
            return _html_response(index_file)

        candidate = (web_root / clean).resolve()
        if not candidate.is_relative_to(web_root):
            raise HTTPException(status_code=404, detail="Not Found")

        if candidate.is_file():
            if candidate.suffix.lower() == ".html":
                return _html_response(candidate)
            return FileResponse(candidate)

        nested_index = candidate / "index.html"
        if nested_index.is_file():
            return _html_response(nested_index)

        if not_found_file.is_file():
            return _html_response(not_found_file, status_code=404)
        return _html_response(index_file)


def create_app(*, web_dist_dir: Path | None = None) -> FastAPI:
    app = FastAPI(
        title="YouTube Downloader API",
        version="0.1.0",
        lifespan=lifespan,
    )

    resolved_web_dist = (
        web_dist_dir
        if web_dist_dir is not None and (web_dist_dir / "index.html").is_file()
        else settings.resolved_web_dist_dir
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
        current_ytdlp = get_yt_dlp_version()
        latest_ytdlp, update_available = ytdlp_update_checker.get_status(current_ytdlp)
        active_web_port = (
            settings.effective_api_port if resolved_web_dist is not None else settings.web_port
        )
        return {
            "status": "ok",
            "ffmpeg": ffmpeg_available(),
            "yt_dlp_version": current_ytdlp,
            "yt_dlp_latest_version": latest_ytdlp,
            "yt_dlp_update_available": update_available,
            "lan_ip": detect_local_lan_ipv4(),
            "web_port": active_web_port,
            "standalone_ui": resolved_web_dist is not None,
            "cleanup_interval_seconds": worker_manager.get_cleanup_interval_seconds(),
            "next_cleanup_at": next_cleanup.isoformat() if next_cleanup is not None else None,
        }

    app.include_router(info.router)
    app.include_router(downloads.router)
    app.include_router(batches.router)
    app.include_router(history.router)

    if resolved_web_dist is not None:
        _mount_static_ui(app, resolved_web_dist)

    return app


app = create_app()
