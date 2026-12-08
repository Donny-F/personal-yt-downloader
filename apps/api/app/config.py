from __future__ import annotations

from pathlib import Path

from pydantic import field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

# Resolve monorepo root .env so `uv run` works from both root and apps/api
API_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = API_DIR.parent.parent


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=(REPO_ROOT / ".env", API_DIR / ".env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    database_url: str = (
        "postgresql+asyncpg://ytdl:ytdl_password@localhost:5432/yt_downloader"
    )
    api_host: str = "0.0.0.0"
    api_port: int = 8000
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
    file_ttl_hours: float = 1.0
    info_cache_ttl_minutes: int = 30
    cleanup_interval_minutes: int = 5
    max_cache_size_mb: int = 2048
    max_cache_files: int = 200
    max_concurrent_jobs: int = 3

    ytdlp_cookies_file: str | None = None
    ytdlp_cookies_from_browser: str | None = None

    @field_validator(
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
    def cors_origin_list(self) -> list[str]:
        return [origin.strip() for origin in self.cors_origins.split(",") if origin.strip()]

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
