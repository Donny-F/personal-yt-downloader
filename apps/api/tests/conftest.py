from __future__ import annotations

from collections.abc import AsyncIterator
from pathlib import Path

import httpx
import pytest
import pytest_asyncio
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from app.config import settings
from app.database import Base, get_db
from app.main import app
from app.services.worker import worker_manager


@pytest_asyncio.fixture
async def db_session_factory(
    request: pytest.FixtureRequest, tmp_path: Path,
) -> AsyncIterator[async_sessionmaker[AsyncSession]]:
    if getattr(request, "param", None) == "file":
        # Concurrent reads must not roll back a worker's transaction on a shared connection.
        engine = create_async_engine(f"sqlite+aiosqlite:///{(tmp_path / 'jobs.db').as_posix()}")
    else:
        engine = create_async_engine(
            "sqlite+aiosqlite:///:memory:",
            connect_args={"check_same_thread": False},
            poolclass=StaticPool,
            future=True,
        )
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    factory = async_sessionmaker(
        bind=engine,
        class_=AsyncSession,
        expire_on_commit=False,
    )
    try:
        yield factory
    finally:
        await engine.dispose()


@pytest_asyncio.fixture
async def client(
    request: pytest.FixtureRequest,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    db_session_factory: async_sessionmaker[AsyncSession],
) -> AsyncIterator[httpx.AsyncClient]:
    storage_path = tmp_path / "storage"
    monkeypatch.setattr(settings, "storage_dir", str(storage_path))
    monkeypatch.setattr(settings, "max_concurrent_jobs", getattr(request, "param", 2))

    async def _override_get_db() -> AsyncIterator[AsyncSession]:
        async with db_session_factory() as session:
            yield session

    app.dependency_overrides[get_db] = _override_get_db
    worker_manager.set_session_factory(db_session_factory)
    await worker_manager.start()

    transport = httpx.ASGITransport(app=app)
    try:
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as ac:
            yield ac
    finally:
        await worker_manager.stop()
        worker_manager.set_session_factory(None)
        app.dependency_overrides.clear()
