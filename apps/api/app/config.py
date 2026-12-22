from __future__ import annotations

from datetime import timedelta
from pathlib import Path
from urllib.parse import urlencode, urlparse

from pydantic import field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict
from sqlalchemy.engine import make_url


def detect_project_root(api_dir: Path) -> Path:
    """Resolve project root for both monorepo (apps/api) and standalone release (api/) layouts."""
    if api_dir.name == "api" and api_dir.parent.name == "apps":
        return api_dir.parent.parent
    return api_dir.parent


# Resolve project root .env so `uv run` works from root, apps/api, or standalone release api/
API_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = detect_project_root(API_DIR)


def resolve_database_url(raw_url: str, base_dir: Path = REPO_ROOT) -> str:
    """Resolve relative SQLite file paths against the monorepo root.

    Non-SQLite URLs (e.g. ``postgresql+asyncpg://...``), in-memory SQLite URLs,
    URI SQLite paths, and already-absolute paths are returned unchanged.
    """
    url = make_url(raw_url)
    if url.get_backend_name() != "sqlite":
        return raw_url

    db_path = url.database
    if not db_path or db_path == ":memory:" or db_path.startswith("file:") or url.query.get("uri"):
        return raw_url

    path = Path(db_path)
    if path.is_absolute():
        return raw_url

    resolved = (base_dir / path).resolve().as_posix()
    query = f"?{urlencode(url.query, doseq=True)}" if url.query else ""
    return f"{url.drivername}:///{resolved}{query}"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=(REPO_ROOT / ".env", REPO_ROOT / ".env.local", API_DIR / ".env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    # Defaults to local SQLite; swap DATABASE_URL to postgresql+asyncpg://... for Postgres.
    database_url: str = "sqlite+aiosqlite:///./storage/yt_downloader.db"
    api_host: str = "0.0.0.0"
    api_port: int = 8000
    port: int | None = None
    web_port: int = 3000
    web_dist_dir: str | None = None
    local_ip: str | None = None
    cors_origins: str = "http://localhost:3000,http://127.0.0.1:3000"
    cors_origin_regex: str | None = (
        r"^https?://("
        r"localhost|127\.0\.0\.1|"
        r"192\.168\.\d{1,3}\.\d{1,3}|"
        r"10\.\d{1,3}\.\d{1,3}\.\d{1,3}|"
        r"172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}"
        r")(:\d+)?$"
    )

    storage_dir: str = "./storage"
    file_ttl_minutes: float | None = None
    # Deprecated fallback for older .env files that still define FILE_TTL_HOURS
    file_ttl_hours: float | None = None
    info_cache_ttl_minutes: int = 30
    # Grace window during which a deleted history item can be restored before permanent purge.
    history_undo_window_seconds: int = 15
    cleanup_interval_minutes: int = 5
    max_cache_size_mb: int = 2048
    max_cache_files: int = 200
    max_concurrent_jobs: int = 3

    ytdlp_cookies_file: str | None = None
    ytdlp_cookies_from_browser: str | None = None

    @field_validator(
        "port",
        "web_dist_dir",
        "local_ip",
        "file_ttl_minutes",
        "file_ttl_hours",
        "ytdlp_cookies_file",
        "ytdlp_cookies_from_browser",
        "cors_origin_regex",
        mode="before",
    )
    @classmethod
    def empty_str_to_none(cls, v: object) -> object:
        if isinstance(v, str) and not v.strip():
            return None
        return v

    @property
    def effective_api_port(self) -> int:
        return self.port if self.port is not None else self.api_port

    @property
    def resolved_web_dist_dir(self) -> Path | None:
        if self.web_dist_dir:
            raw = Path(self.web_dist_dir)
            candidate = raw if raw.is_absolute() else (REPO_ROOT / raw).resolve()
            return candidate if (candidate / "index.html").is_file() else None
        default_dir = (REPO_ROOT / "web").resolve()
        return default_dir if (default_dir / "index.html").is_file() else None

    @property
    def resolved_database_url(self) -> str:
        return resolve_database_url(self.database_url, REPO_ROOT)

    @property
    def cors_origin_list(self) -> list[str]:
        origins = [origin.strip() for origin in self.cors_origins.split(",") if origin.strip()]
        port_suffix = "" if self.web_port == 80 else f":{self.web_port}"
        origins.append(f"http://localhost{port_suffix}")
        origins.append(f"http://127.0.0.1{port_suffix}")
        if self.local_ip:
            for raw_entry in self.local_ip.split(","):
                entry = raw_entry.strip()
                if not entry:
                    continue
                has_scheme = "://" in entry
                parsed = urlparse(entry if has_scheme else f"http://{entry}")
                host = parsed.hostname
                if not host:
                    continue
                if has_scheme:
                    origins.append(f"{parsed.scheme}://{parsed.netloc}")
                else:
                    port = parsed.port if parsed.port is not None else self.web_port
                    origins.append(f"http://{host}" if port == 80 else f"http://{host}:{port}")
        return list(dict.fromkeys(origins))

    @property
    def effective_file_ttl_minutes(self) -> float:
        if self.file_ttl_minutes is not None:
            return self.file_ttl_minutes
        if self.file_ttl_hours is not None:
            return self.file_ttl_hours * 60.0
        return 60.0

    @property
    def file_ttl_timedelta(self) -> timedelta:
        return timedelta(minutes=self.effective_file_ttl_minutes)

    @property
    def storage_root(self) -> Path:
        raw = Path(self.storage_dir)
        if raw.is_absolute():
            return raw
        return (REPO_ROOT / raw).resolve()

    @property
    def media_dir(self) -> Path:
        return self.storage_root / "media"

    @property
    def tmp_dir(self) -> Path:
        return self.storage_root / "tmp"

    @property
    def zip_dir(self) -> Path:
        return self.storage_root / "zips"


settings = Settings()
