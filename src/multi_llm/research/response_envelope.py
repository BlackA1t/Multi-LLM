"""Transport syntax for automatic clipboard imports."""
from dataclasses import dataclass
import hashlib
import re

TRANSPORT_VERSION = 1
BEGIN = re.compile(r"\AMLLM/1 RESPONSE BEGIN ([0-9a-f]{64}) ([a-z0-9_-]{1,32})([ \t]*\r?\n|[ \t])")
END_TOKEN = "MLLM/1 RESPONSE END "
END = re.compile(r"([0-9a-f]{64}) ([a-z0-9_-]{1,32})\Z")
MARKER = re.compile(r"MLLM/1 RESPONSE (?:BEGIN|END)")


@dataclass(frozen=True)
class Envelope:
    scope: str
    provider: str
    body: str


def parse_response(text: str) -> Envelope | None:
    view = text.strip(" \t\r\n")
    begin = BEGIN.match(view)
    prefix, token, tail = view.rpartition(END_TOKEN)
    end = END.fullmatch(tail) if token else None
    if not begin or not end or begin.groups()[:2] != end.groups() or begin.end() >= len(prefix):
        return None
    if "\n" in begin[3] and prefix.endswith("\n"):
        body = prefix[begin.end():].removesuffix("\n").removesuffix("\r")
    elif prefix.endswith((" ", "\t")) and "\n" not in view and "\r" not in view:
        body = prefix[begin.end():-1]
    else:
        return None
    if not body.strip() or MARKER.search(body) or "\0" in body:
        return None
    return Envelope(begin[1], begin[2], body)


def scope_for(session_id: str, phase: str, round_id: str, kind: str, fingerprint: str) -> str:
    return hashlib.sha256("\0".join((str(TRANSPORT_VERSION), session_id, phase, round_id, kind, fingerprint)).encode()).hexdigest()


def transport_copy(prompt: str, scope: str) -> str:
    return (
        f"{prompt}\n\n"
        "Multi-LLM response transport MLLM/1. Apply these markers only to your final answer. "
        "Replace <provider-id> in both markers with your canonical provider ID, or unknown if uncertain. "
        "Keep all substantive instructions and the structure of the answer. Use one pair of markers.\n"
        f"MLLM/1 RESPONSE BEGIN {scope} <provider-id>\n"
        "Put the full answer here.\n"
        f"MLLM/1 RESPONSE END {scope} <provider-id>"
    )
