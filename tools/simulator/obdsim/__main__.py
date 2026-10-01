"""obdsim command line.

    python -m obdsim                              # ELM327 on tcp://127.0.0.1:35000, default car
    python -m obdsim --config my-car.yaml
    python -m obdsim --trace traces/example/synthetic-basic.log
    python -m obdsim --can vcan0                  # also serve ECUs on SocketCAN vcan0
    python -m obdsim --can vcan0 --no-elm         # CAN only
    python -m obdsim --host 0.0.0.0 --ws-port 35080   # also WebSocket (mobile app simulator mode)
"""

from __future__ import annotations

import argparse
import asyncio
import logging
import threading
from pathlib import Path

from .config import load_config
from .ecu import Backend, EcuBackend
from .tcp import start_elm_server
from .trace import TraceBackend, parse_trace

log = logging.getLogger("obdsim")


def build_backend(args: argparse.Namespace) -> Backend:
    if args.trace:
        return TraceBackend(parse_trace(Path(args.trace).read_text(encoding="utf-8")))
    return EcuBackend.from_config(load_config(args.config))


def start_can(backend: Backend, interface: str, channel: str) -> threading.Thread:
    import can

    from .vcan import CanEcuServer

    bus = can.Bus(interface=interface, channel=channel)
    server = CanEcuServer(backend, bus)
    thread = threading.Thread(target=server.serve_forever, name="can-ecu", daemon=True)
    thread.start()
    log.info("ECU emulator on %s:%s", interface, channel)
    return thread


async def run_elm(backend: Backend, host: str, port: int, ws_port: int | None) -> None:
    server = await start_elm_server(backend, host, port)
    log.info("ELM327 emulator on tcp://%s:%d", host, port)
    if ws_port:
        from .ws import start_ws_server

        await start_ws_server(backend, host, ws_port)
        log.info("ELM327 emulator on ws://%s:%d", host, ws_port)
    async with server:
        await server.serve_forever()


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(prog="obdsim", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    src = p.add_mutually_exclusive_group()
    src.add_argument("--config", help="vehicle YAML (default: bundled configs/default.yaml)")
    src.add_argument("--trace", help="replay a trace file instead of the YAML model")
    p.add_argument("--host", default="127.0.0.1", help="ELM TCP bind address (default 127.0.0.1)")
    p.add_argument("--elm-port", type=int, default=35000)
    p.add_argument("--no-elm", action="store_true", help="do not start the ELM327 TCP server")
    p.add_argument("--ws-port", type=int, default=None, help="also serve the ELM327 over WebSocket (mobile app)")
    p.add_argument("--can", metavar="CHANNEL", help="serve ECUs on a CAN channel, e.g. vcan0")
    p.add_argument("--can-interface", default="socketcan", help="python-can interface (default socketcan)")
    p.add_argument("-v", "--verbose", action="store_true")
    args = p.parse_args(argv)

    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO, format="%(asctime)s %(name)s %(message)s")
    if args.no_elm and not args.can:
        p.error("--no-elm requires --can")

    backend = build_backend(args)
    can_thread = start_can(backend, args.can_interface, args.can) if args.can else None
    try:
        if args.no_elm:
            assert can_thread is not None
            while can_thread.is_alive():
                can_thread.join(0.5)
        else:
            asyncio.run(run_elm(backend, args.host, args.elm_port, args.ws_port))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
