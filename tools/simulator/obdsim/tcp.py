"""ELM327 emulator exposed over TCP (like Wi-Fi OBD adapters, default port 35000)."""

from __future__ import annotations

import asyncio
import logging

from .ecu import Backend
from .elm import Elm327

log = logging.getLogger(__name__)


async def _session(backend: Backend, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    elm = Elm327(backend)
    peer = writer.get_extra_info("peername")
    log.info("client connected: %s", peer)
    line = bytearray()
    prev_cr = False
    try:
        while True:
            chunk = await reader.read(1024)
            if not chunk:
                break
            # ELM327 terminates commands on CR; accept LF and CRLF too so `nc` works interactively.
            for byte in chunk:
                if byte == 0x0A and prev_cr:
                    prev_cr = False
                    continue
                if byte in (0x0D, 0x0A):
                    prev_cr = byte == 0x0D
                    out = elm.handle_line(line.decode("ascii", errors="replace"))
                    line.clear()
                    writer.write(out.encode("ascii"))
                    await writer.drain()
                else:
                    prev_cr = False
                    line.append(byte)
    except ConnectionError:
        pass
    finally:
        log.info("client disconnected: %s", peer)
        writer.close()


async def start_elm_server(backend: Backend, host: str = "127.0.0.1", port: int = 35000) -> asyncio.Server:
    """Starts the server; each TCP connection gets its own ELM327 state."""
    return await asyncio.start_server(lambda r, w: _session(backend, r, w), host, port)
