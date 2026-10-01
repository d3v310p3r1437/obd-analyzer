"""ELM327 emulator over WebSocket, for the mobile app's simulator mode.

React Native ships a WebSocket client, so the app needs no extra native TCP module. Each message
carries part of the ELM text stream (commands end with CR); replies are sent as text.
"""

from __future__ import annotations

import logging

from websockets.asyncio.server import Server, ServerConnection, serve

from .ecu import Backend
from .elm import Elm327
from .tcp import LineSplitter

log = logging.getLogger(__name__)


async def start_ws_server(backend: Backend, host: str = "127.0.0.1", port: int = 35080) -> Server:
    """Starts the server; each WebSocket connection gets its own ELM327 state."""

    async def handler(ws: ServerConnection) -> None:
        elm = Elm327(backend)
        splitter = LineSplitter()
        log.info("websocket client connected: %s", ws.remote_address)
        async for message in ws:
            data = message.encode("ascii", errors="replace") if isinstance(message, str) else message
            for line in splitter.feed(data):
                await ws.send(elm.handle_line(line))

    return await serve(handler, host, port)
