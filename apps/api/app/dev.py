from __future__ import annotations

import argparse
import sys
from collections.abc import Sequence

import uvicorn

from app.config import settings


def main(argv: Sequence[str] | None = None) -> None:
    """Start the FastAPI server using API_HOST and API_PORT from .env."""
    parser = argparse.ArgumentParser(
        description="Run the Personal YT Downloader FastAPI server.",
    )
    parser.add_argument(
        "--no-reload",
        action="store_true",
        help="Disable auto-reload for production/launcher mode.",
    )
    args = parser.parse_args([] if argv is None else list(argv))

    uvicorn.run(
        "app.main:app",
        host=settings.api_host,
        port=settings.effective_api_port,
        reload=not args.no_reload,
    )


if __name__ == "__main__":
    main(sys.argv[1:])
