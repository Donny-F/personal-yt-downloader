from __future__ import annotations

import re

RETRY_DELAYS = (5, 7, 10, 20, 30)

# yt-dlp wraps network failures and access restrictions in the same DownloadError.
_RESTRICTED = re.compile(
    r"private video|video is private|deleted|removed|no longer available|video unavailable|"
    r"members.only|join this channel|sign in|log in|login required|not a bot|captcha|"
    r"age.restricted|confirm your age|not available in your country|geo.restricted|"
    r"copyright|requires payment|premium.only|access denied|permission denied",
    re.IGNORECASE,
)
_TRANSIENT = re.compile(
    r"\bHTTP(?: Error| status(?: code)?)?[: ]+\b(?:403|408|500|502|503|504)\b|"
    r"\btimed? out\b|\btimeout\b|connection (?:was )?(?:reset|aborted|refused|closed)|"
    r"remote end closed connection|network is unreachable|temporary failure in name resolution|"
    r"incomplete read|incompleteread|temporarily unavailable",
    re.IGNORECASE,
)


def is_transient_failure(error: Exception) -> bool:
    message = str(error)
    if _RESTRICTED.search(message):
        return False
    return isinstance(error, (TimeoutError, ConnectionError)) or bool(_TRANSIENT.search(message))
