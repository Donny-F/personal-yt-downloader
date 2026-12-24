from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.database import get_db
from app.schemas import InfoRequest, InfoResponse
from app.services.media_cache import get_or_fetch_playlist_info, get_or_fetch_video_info
from app.services.retries import explain_failure
from app.services.youtube import (
    InvalidYouTubeUrlError,
    LivestreamNotSupportedError,
    YouTubeExtractionError,
    parse_youtube_url,
)

router = APIRouter(prefix="/api/v1", tags=["info"])
DbSession = Annotated[AsyncSession, Depends(get_db)]


@router.post("/info", response_model=InfoResponse)
async def inspect_url(
    payload: InfoRequest,
    db: DbSession,
) -> InfoResponse:
    try:
        parsed = parse_youtube_url(payload.link)
    except InvalidYouTubeUrlError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    use_playlist = False
    if payload.mode == "playlist":
        if not parsed.playlist_id:
            raise HTTPException(
                status_code=400,
                detail="This URL does not contain a playlist ID.",
            )
        use_playlist = True
    elif payload.mode == "video":
        if not parsed.video_id:
            raise HTTPException(
                status_code=400,
                detail="This URL points to a playlist, not a single video.",
            )
        use_playlist = False
    else:
        use_playlist = parsed.is_playlist_url

    try:
        if use_playlist:
            return await get_or_fetch_playlist_info(db, payload.link, refresh=payload.refresh)
        return await get_or_fetch_video_info(db, payload.link, refresh=payload.refresh)
    except InvalidYouTubeUrlError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except LivestreamNotSupportedError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except YouTubeExtractionError as exc:
        raise HTTPException(status_code=502, detail=explain_failure(str(exc)).message) from exc
