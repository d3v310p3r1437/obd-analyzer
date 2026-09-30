"""Trace replay.

Trace format (`obdsim trace v1`, UTF-8 text, one item per line):

    # comment / metadata
    > 01 0C                 request payload (hex, spaces optional)
    < 7E8 41 0C 1A F8       response: CAN id, then de-segmented payload
    < 7E9 41 0C 1A F8       more responses to the same request (other ECUs)

A request with no `<` lines means "no response" (ELM prints NO DATA). When the same request
appears several times, replay returns its recorded responses in order and wraps around.
"""

from __future__ import annotations

import threading
from dataclasses import dataclass, field

from .ecu import Response


@dataclass
class Exchange:
    request: bytes
    responses: list[Response] = field(default_factory=list)


def _hex(text: str, lineno: int) -> bytes:
    try:
        data = bytes.fromhex(text)
    except ValueError as exc:
        raise ValueError(f"line {lineno}: invalid hex {text!r}") from exc
    if not data:
        raise ValueError(f"line {lineno}: empty payload")
    return data


def parse_trace(text: str) -> list[Exchange]:
    exchanges: list[Exchange] = []
    for lineno, raw in enumerate(text.splitlines(), start=1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        kind, _, rest = line.partition(" ")
        rest = rest.strip()
        if kind == ">":
            exchanges.append(Exchange(_hex(rest, lineno)))
        elif kind == "<":
            if not exchanges:
                raise ValueError(f"line {lineno}: response before any request")
            can_id_text, _, payload_text = rest.partition(" ")
            try:
                can_id = int(can_id_text, 16)
            except ValueError as exc:
                raise ValueError(f"line {lineno}: invalid CAN id {can_id_text!r}") from exc
            exchanges[-1].responses.append((can_id, _hex(payload_text, lineno)))
        else:
            raise ValueError(f"line {lineno}: expected '>' or '<', got {kind!r}")
    return exchanges


class TraceBackend:
    """Replays recorded exchanges. Physical requests (`header`) are answered by `header + 8` only."""

    bus_active = True
    protocol = 6

    def __init__(self, exchanges: list[Exchange]) -> None:
        self._by_request: dict[bytes, list[list[Response]]] = {}
        for ex in exchanges:
            self._by_request.setdefault(ex.request, []).append(ex.responses)
        self._cursor: dict[bytes, int] = {}
        self._lock = threading.Lock()

    def respond(self, request: bytes, header: int | None) -> list[Response]:
        with self._lock:
            recorded = self._by_request.get(request)
            if not recorded:
                return []
            i = self._cursor.get(request, 0)
            self._cursor[request] = (i + 1) % len(recorded)
            responses = recorded[i]
        if header is not None:
            responses = [r for r in responses if r[0] == header + 8]
        return list(responses)
