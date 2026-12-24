from __future__ import annotations

import re
from typing import NamedTuple

RETRY_DELAYS = (5, 7, 10, 20, 30)


class Failure(NamedTuple):
    message: str
    retryable: bool = False


# yt-dlp wraps network failures and access restrictions in the same DownloadError.
# Specific restrictions take precedence over generic sign-in and HTTP messages.
_RULES = (
    (r"private video|video is private", Failure("This video is private.")),
    (r"deleted|removed|no longer available|copyright", Failure("This video is no longer available.")),
    (
        r"members.only|join this channel|requires payment|premium.only",
        Failure("You need a membership to watch this video."),
    ),
    (r"age.restricted|confirm your age", Failure("YouTube needs to check your age for this video.")),
    (
        r"not available in your country|geo.restricted",
        Failure("This video isn’t available in your region."),
    ),
    (
        r"not a bot|captcha|confirm you.re human",
        Failure("YouTube wants to check that you’re not a bot.", True),
    ),
    (r"sign in|log in|login required", Failure("YouTube needs you to sign in to watch this video.")),
    (r"video unavailable|video is unavailable|HTTP Error 404", Failure("This video isn’t available.")),
    (r"livestreams are not supported", Failure("This livestream isn’t ready to download.")),
    (
        r"format is not available|no mp4 video formats",
        Failure("That quality isn’t available. Try another one."),
    ),
    (r"no space left|disk full|not enough space", Failure("There’s not enough space to save the file.")),
    (r"permission denied|access is denied", Failure("The app can’t save files in this folder.")),
    (
        r"HTTP Error 429|too many requests",
        Failure("YouTube is asking us to slow down. Try again later."),
    ),
    (r"\b403\b|access denied", Failure("YouTube didn’t let us download this video.", True)),
    (r"\btimed? out\b|\btimeout\b|HTTP Error 408", Failure("YouTube took too long to respond.", True)),
    (
        (
            r"connection (?:was )?(?:reset|aborted|refused|closed)|network is unreachable|"
            r"name resolution|incomplete ?read|remote end closed"
        ),
        Failure("We lost the connection to YouTube.", True),
    ),
    (
        r"HTTP(?: Error| status(?: code)?)?[: ]+5\d\d\b|temporarily unavailable",
        Failure("YouTube isn’t responding right now.", True),
    ),
)


def explain_failure(detail: str, *, download: bool = True) -> Failure:
    for pattern, failure in _RULES:
        if re.search(pattern, detail, re.IGNORECASE):
            return failure
    if download:
        return Failure("We couldn’t get the video from YouTube this time.", True)
    return Failure("We couldn’t finish preparing your file.")
