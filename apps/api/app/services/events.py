from __future__ import annotations

import asyncio
from collections import defaultdict
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any


class EventBroker:
    """In-memory async pub/sub broker backing SSE endpoints."""

    def __init__(self, max_queue_size: int = 100) -> None:
        self._max_queue_size = max_queue_size
        self._subscribers: dict[str, set[asyncio.Queue[dict[str, Any]]]] = defaultdict(set)

    @asynccontextmanager
    async def subscribe(self, channel: str) -> AsyncIterator[asyncio.Queue[dict[str, Any]]]:
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=self._max_queue_size)
        self._subscribers[channel].add(queue)
        try:
            yield queue
        finally:
            subs = self._subscribers.get(channel)
            if subs is not None:
                subs.discard(queue)
                if not subs:
                    self._subscribers.pop(channel, None)

    def publish(self, channel: str, payload: dict[str, Any]) -> None:
        subscribers = self._subscribers.get(channel)
        if not subscribers:
            return
        for queue in list(subscribers):
            if queue.full():
                try:
                    queue.get_nowait()
                except asyncio.QueueEmpty:
                    pass
            try:
                queue.put_nowait(payload)
            except asyncio.QueueFull:
                pass

    def publish_threadsafe(
        self,
        loop: asyncio.AbstractEventLoop | None,
        channel: str,
        payload: dict[str, Any],
    ) -> None:
        if loop is None or loop.is_closed():
            return
        try:
            loop.call_soon_threadsafe(self.publish, channel, payload)
        except RuntimeError:
            pass


event_broker = EventBroker()
