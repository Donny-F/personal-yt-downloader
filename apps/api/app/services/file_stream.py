from __future__ import annotations

import os
from typing import Any

from fastapi.responses import FileResponse
from starlette.types import Receive, Scope, Send

from app.services.worker import worker_manager


class TrackedFileResponse(FileResponse):
    """FileResponse that pins its target file against cleanup/eviction until streaming completes."""

    def __init__(self, path: str | os.PathLike[str], *args: Any, **kwargs: Any) -> None:
        super().__init__(path, *args, **kwargs)
        self._tracked_path = os.fspath(path)
        self._pin_released = False
        worker_manager.acquire_active_file(self._tracked_path)

    def _release_pin(self) -> None:
        if not self._pin_released:
            self._pin_released = True
            worker_manager.release_active_file(self._tracked_path)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            self._release_pin()
