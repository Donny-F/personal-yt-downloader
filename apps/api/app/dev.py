from __future__ import annotations

import uvicorn

from app.config import settings


def main() -> None:
    """Start the FastAPI dev server using API_HOST and API_PORT from .env."""
    uvicorn.run(
        "app.main:app",
        host=settings.api_host,
        port=settings.api_port,
        reload=True,
    )


if __name__ == "__main__":
    main()
