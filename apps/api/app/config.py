from __future__ import annotations

from datetime import timedelta
from pathlib import Path
from urllib.parse import urlencode, urlparse

from pydantic import field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict
from sqlalchemy.engine import make_url

# Resolve monorepo root .env so `uv run` works from both root and apps/api
API_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = API_DIR.parent.parent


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
    web_port: int = 3000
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
    cleanup_interval_minutes: int = 5
    max_cache_size_mb: int = 2048
    max_cache_files: int = 200
    max_concurrent_jobs: int = 3

    ytdlp_cookies_file: str | None = None
    ytdlp_cookies_from_browser: str | None = None

    @field_validator(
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
