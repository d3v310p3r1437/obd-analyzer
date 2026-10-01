"""ELM327 emulator exposed over TCP (like Wi-Fi OBD adapters, default port 35000)."""

from __future__ import annotations

import asyncio
import logging

from .ecu import Backend
from .elm import Elm327

log = logging.getLogger(__name__)


class LineSplitter:
    """Splits a byte stream into command lines. ELM327 terminates commands on CR; LF and CRLF are
    accepted too so `nc` works interactively."""

    def __init__(self) -> None:
        self._line = bytearray()
        self._prev_cr = False

    def feed(self, chunk: bytes) -> list[str]:
        lines: list[str] = []
        for byte in chunk:
            if byte == 0x0A and self._prev_cr:
                self._prev_cr = False
                continue
            if byte in (0x0D, 0x0A):
                self._prev_cr = byte == 0x0D
                lines.append(self._line.decode("ascii", errors="replace"))
                self._line.clear()
            else:
                self._prev_cr = False
                self._line.append(byte)
        return lines


async def _session(backend: Backend, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    elm = Elm327(backend)
    splitter = LineSplitter()
    peer = writer.get_extra_info("peername")
    log.info("client connected: %s", peer)
    try:
        while True:
            chunk = await reader.read(1024)
            if not chunk:
                break
            for line in splitter.feed(chunk):
                writer.write(elm.handle_line(line).encode("ascii"))
                await writer.drain()
    except ConnectionError:
        pass
    finally:
        log.info("client disconnected: %s", peer)
        writer.close()


async def start_elm_server(backend: Backend, host: str = "127.0.0.1", port: int = 35000) -> asyncio.Server:
    """Starts the server; each TCP connection gets its own ELM327 state."""
    return await asyncio.start_server(lambda r, w: _session(backend, r, w), host, port)
