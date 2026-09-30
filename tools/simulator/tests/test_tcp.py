import asyncio

from obdsim.config import load_config
from obdsim.ecu import EcuBackend
from obdsim.tcp import start_elm_server


async def _read_until_prompt(reader: asyncio.StreamReader) -> str:
    data = await asyncio.wait_for(reader.readuntil(b">"), timeout=2)
    return data.decode("ascii")


def test_tcp_atz_returns_elm327_banner():
    """Acceptance: `nc localhost 35000` -> `ATZ` -> `ELM327 v1.5`."""

    async def scenario() -> None:
        server = await start_elm_server(EcuBackend.from_config(load_config(None)), "127.0.0.1", 0)
        port = server.sockets[0].getsockname()[1]
        try:
            reader, writer = await asyncio.open_connection("127.0.0.1", port)
            writer.write(b"ATZ\r")
            await writer.drain()
            assert "ELM327 v1.5" in await _read_until_prompt(reader)

            writer.write(b"ATE0\r")
            await _read_until_prompt(reader)
            # Newline-terminated input (as typed in nc) also works.
            writer.write(b"010C\n")
            out = await _read_until_prompt(reader)
            assert "41 0C 1A F8" in out
            writer.close()
            await writer.wait_closed()
        finally:
            server.close()
            await server.wait_closed()

    asyncio.run(scenario())


def test_tcp_sessions_are_independent():
    async def scenario() -> None:
        server = await start_elm_server(EcuBackend.from_config(load_config(None)), "127.0.0.1", 0)
        port = server.sockets[0].getsockname()[1]
        try:
            r1, w1 = await asyncio.open_connection("127.0.0.1", port)
            r2, w2 = await asyncio.open_connection("127.0.0.1", port)
            w1.write(b"ATE0\r")
            await _read_until_prompt(r1)
            w2.write(b"ATI\r")
            assert (await _read_until_prompt(r2)).startswith("ATI")  # echo still on for session 2
            for w in (w1, w2):
                w.close()
                await w.wait_closed()
        finally:
            server.close()
            await server.wait_closed()

    asyncio.run(scenario())
