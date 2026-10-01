import asyncio

from websockets.asyncio.client import connect

from obdsim.config import load_config
from obdsim.ecu import EcuBackend
from obdsim.tcp import LineSplitter
from obdsim.ws import start_ws_server


def test_line_splitter_handles_cr_lf_crlf_and_partial_chunks():
    s = LineSplitter()
    assert s.feed(b"ATZ\rATE0\nAT") == ["ATZ", "ATE0"]
    assert s.feed(b"I\r\n010C\r") == ["ATI", "010C"]


def test_websocket_elm_session():
    async def scenario() -> None:
        server = await start_ws_server(EcuBackend.from_config(load_config(None)), "127.0.0.1", 0)
        port = next(iter(server.sockets)).getsockname()[1]
        try:
            async with connect(f"ws://127.0.0.1:{port}") as ws:
                await ws.send("ATZ\r")
                assert "ELM327 v1.5" in await asyncio.wait_for(ws.recv(), 2)
                await ws.send("ATE0\r")
                await asyncio.wait_for(ws.recv(), 2)
                # A command split over two messages still works.
                await ws.send("AT#OB")
                await ws.send("DSIM\r")
                assert await asyncio.wait_for(ws.recv(), 2) == "OBDSIM v0.1\r\r>"
                await ws.send(b"010C\r")
                assert "41 0C 1A F8" in await asyncio.wait_for(ws.recv(), 2)
        finally:
            server.close()
            await server.wait_closed()

    asyncio.run(scenario())
