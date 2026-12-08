from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta

from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.models import MediaCache, utcnow
from app.schemas import PlaylistInfoResponse, VideoInfoResponse
from app.services import youtube
from app.services.youtube import InvalidYouTubeUrlError, parse_youtube_url


def ensure_utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


async def get_or_fetch_video_info(
    session: AsyncSession,
    url: str,
    *,
    refresh: bool = False,
) -> VideoInfoResponse:
    parsed = parse_youtube_url(url)
    if not parsed.video_id:
        raise InvalidYouTubeUrlError("URL points to a playlist, not a single video.")

    cache_key = f"video:{parsed.video_id}"
    now = utcnow()

    if not refresh:
        cached_row = await session.get(MediaCache, cache_key)
        if cached_row is not None:
            expires_at = ensure_utc(cached_row.expires_at)
            if expires_at is not None and expires_at > now:
                info = VideoInfoResponse.model_validate(cached_row.payload)
                return info.model_copy(
                    update={
                        "has_playlist": parsed.has_playlist,
                        "playlist_id": parsed.playlist_id,
                        "cached": True,
                    }
                )

    fresh = await asyncio.to_thread(youtube.fetch_video_info, url)
    expires_at = utcnow() + timedelta(minutes=settings.info_cache_ttl_minutes)
    payload = fresh.model_dump(mode="json")
    payload["cached"] = False

    existing = await session.get(MediaCache, cache_key)
    if existing is not None:
        existing.kind = "video"
        existing.source_id = fresh.video_id
        existing.payload = payload
        existing.expires_at = expires_at
        existing.updated_at = utcnow()
    else:
        session.add(
            MediaCache(
                cache_key=cache_key,
                kind="video",
                source_id=fresh.video_id,
                payload=payload,
                expires_at=expires_at,
            )
        )
    await session.commit()
    return fresh


async def get_or_fetch_playlist_info(
    session: AsyncSession,
    url: str,
    *,
    refresh: bool = False,
) -> PlaylistInfoResponse:
    parsed = parse_youtube_url(url)
    if not parsed.playlist_id:
        raise InvalidYouTubeUrlError("URL does not contain a YouTube playlist ID.")

    cache_key = f"playlist:{parsed.playlist_id}"
    now = utcnow()

    if not refresh:
        cached_row = await session.get(MediaCache, cache_key)
        if cached_row is not None:
            expires_at = ensure_utc(cached_row.expires_at)
            if expires_at is not None and expires_at > now:
                info = PlaylistInfoResponse.model_validate(cached_row.payload)
                return info.model_copy(update={"cached": True})

    fresh = await asyncio.to_thread(youtube.fetch_playlist_info, url)
    expires_at = utcnow() + timedelta(minutes=settings.info_cache_ttl_minutes)
    payload = fresh.model_dump(mode="json")
    payload["cached"] = False

    existing = await session.get(MediaCache, cache_key)
    if existing is not None:
        existing.kind = "playlist"
        existing.source_id = fresh.playlist_id
        existing.payload = payload
        existing.expires_at = expires_at
        existing.updated_at = utcnow()
    else:
        session.add(
            MediaCache(
                cache_key=cache_key,
                kind="playlist",
                source_id=fresh.playlist_id,
                payload=payload,
                expires_at=expires_at,
            )
        )
    await session.commit()
    return fresh
