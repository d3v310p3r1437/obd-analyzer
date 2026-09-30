"""ECU emulator on a CAN bus (Linux SocketCAN `vcan0`, or any python-can interface).

Answers ISO-TP single-frame OBD requests on the functional id 0x7DF and on each ECU's physical
id. Multi-frame responses wait for the tester's flow control, which is expected on
`response id - 8` (standard 11-bit OBD addressing, e.g. 0x7E8 -> 0x7E0).
"""

from __future__ import annotations

import logging
import threading
import time

import can

from .ecu import Backend
from .isotp import parse_single_frame, segment

log = logging.getLogger(__name__)

FUNCTIONAL_ID = 0x7DF
PAD_BYTE = 0xAA
FC_TIMEOUT_S = 1.0  # N_Bs


def _stmin_seconds(raw: int) -> float:
    if raw <= 0x7F:
        return raw / 1000
    if 0xF1 <= raw <= 0xF9:
        return (raw - 0xF0) / 10000
    return 0.127  # reserved values -> use the maximum (ISO 15765-2)


class CanEcuServer:
    def __init__(self, backend: Backend, bus: can.BusABC, physical_ids: set[int] | None = None) -> None:
        self.backend = backend
        self.bus = bus
        self._stop = threading.Event()
        if physical_ids is None:
            ecus = getattr(backend, "ecus", [])
            physical_ids = {e.config.tx for e in ecus} or set(range(0x7E0, 0x7E8))
        self.physical_ids = physical_ids

    def stop(self) -> None:
        self._stop.set()

    def serve_forever(self) -> None:
        while not self._stop.is_set():
            msg = self.bus.recv(0.1)
            if msg is None or msg.is_extended_id or msg.is_error_frame:
                continue
            self.handle(msg)

    def handle(self, msg: can.Message) -> None:
        if msg.arbitration_id == FUNCTIONAL_ID:
            header = None
        elif msg.arbitration_id in self.physical_ids:
            header = msg.arbitration_id
        else:
            return
        request = parse_single_frame(bytes(msg.data))
        if request is None:
            return  # flow control or multi-frame request outside a transfer: ignore
        for can_id, payload in self.backend.respond(request, header):
            self._send_payload(can_id, payload)

    def _send(self, can_id: int, data: bytes) -> None:
        self.bus.send(can.Message(arbitration_id=can_id, data=data, is_extended_id=False))

    def _wait_flow_control(self, tester_id: int) -> tuple[int, float] | None:
        """Returns (block_size, stmin_seconds), or None on timeout/overflow."""
        deadline = time.monotonic() + FC_TIMEOUT_S
        while (remaining := deadline - time.monotonic()) > 0 and not self._stop.is_set():
            msg = self.bus.recv(min(remaining, 0.1))
            if msg is None or msg.arbitration_id != tester_id or not msg.data:
                continue
            flag = msg.data[0]
            if flag == 0x30 and len(msg.data) >= 3:
                return msg.data[1], _stmin_seconds(msg.data[2])
            if flag == 0x31:  # wait
                deadline = time.monotonic() + FC_TIMEOUT_S
                continue
            if flag == 0x32:  # overflow
                return None
        return None

    def _send_payload(self, can_id: int, payload: bytes) -> None:
        frames = segment(payload, pad=PAD_BYTE)
        self._send(can_id, frames[0])
        if len(frames) == 1:
            return
        tester_id = can_id - 8
        fc = self._wait_flow_control(tester_id)
        if fc is None:
            log.warning("no flow control from %03X, aborting transfer", tester_id)
            return
        block_size, stmin = fc
        sent_in_block = 0
        for frame in frames[1:]:
            if block_size and sent_in_block == block_size:
                fc = self._wait_flow_control(tester_id)
                if fc is None:
                    log.warning("no flow control from %03X, aborting transfer", tester_id)
                    return
                block_size, stmin = fc
                sent_in_block = 0
            if stmin:
                time.sleep(stmin)
            self._send(can_id, frame)
            sent_in_block += 1
