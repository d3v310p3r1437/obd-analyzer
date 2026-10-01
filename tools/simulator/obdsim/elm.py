"""ELM327 v1.5 AT-command emulator: ISO 15765-4 CAN 11/500 and K-Line (ISO 9141-2, ISO 14230 KWP).

Deliberately models the quirks a real driver has to cope with: command echo, CR vs CR/LF,
`SEARCHING...` on the first request in auto mode, `BUS INIT: ...OK/ERROR` on K-Line, `NO DATA`,
`UNABLE TO CONNECT`, `CAN ERROR`, the ELM multi-frame layout (`014` / `0: ..` lines) when headers
are off, and K-Line message splitting (3 DTC slots per message, sequenced Mode 09 messages).

Not emulated (yet): repeat-last-command on empty line, response-count suffix (`010C1`),
29-bit headers, J1850. K-Line source address = 0x10 + 8 * (ECU index derived from 0x7E8..0x7EF).
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from .ecu import Backend, Response
from .isotp import segment

VERSION = "ELM327 v1.5"
DEVICE_DESCRIPTION = "OBDII to RS232 Interpreter"
SIM_IDENT = "OBDSIM v0.1"
FUNCTIONAL_HEADER = 0x7DF

CAN_PROTOCOL = 6  # ISO 15765-4 CAN (11 bit ID, 500 kbaud)
KLINE_PROTOCOLS = {3, 4, 5}
PROTOCOL_NAMES = {
    1: "SAE J1850 PWM",
    2: "SAE J1850 VPW",
    3: "ISO 9141-2",
    4: "ISO 14230-4 (KWP 5BAUD)",
    5: "ISO 14230-4 (KWP FAST)",
    6: "ISO 15765-4 (CAN 11/500)",
    7: "ISO 15765-4 (CAN 29/500)",
    8: "ISO 15765-4 (CAN 11/250)",
    9: "ISO 15765-4 (CAN 29/250)",
    10: "SAE J1939 (CAN 29/250)",
}

HEX_RE = re.compile(r"^[0-9A-F]+$")
# Settings that are accepted and acknowledged but have no effect in the simulator.
NOOP_RE = re.compile(r"^(AT[0-2]|ST[0-9A-F]{2}|CAF[01]|CFC[01]|M[01]|R[01]|PC)$")


@dataclass
class _Settings:
    echo: bool = True
    linefeed: bool = False
    spaces: bool = True
    headers: bool = False
    auto: bool = True
    protocol: int = 0  # 0 = not yet determined
    header: int = FUNCTIONAL_HEADER
    kline_initialized: bool = False


class Elm327:
    def __init__(self, backend: Backend) -> None:
        self.backend = backend
        self.s = _Settings()

    # -- public ---------------------------------------------------------------------------

    def handle_line(self, line: str) -> str:
        """Processes one command line (without terminator) and returns the full output incl. prompt."""
        raw = line.strip()
        echo = raw + "\r" if self.s.echo and raw else ""
        cmd = raw.upper().replace(" ", "")
        if not cmd:
            return ">"
        if cmd.startswith("AT"):
            lines = self._at(cmd[2:])
        else:
            lines = self._obd(cmd)
        eol = "\r\n" if self.s.linefeed else "\r"  # ATL may have just changed it
        return echo + eol.join(lines) + eol + eol + ">"

    # -- AT commands ----------------------------------------------------------------------

    def _reset(self) -> None:
        self.s = _Settings()

    def _at(self, c: str) -> list[str]:
        if c in ("Z", "WS"):
            self._reset()
            return ["", VERSION] if c == "Z" else [VERSION]
        if c == "D":
            keep_protocol = (self.s.auto, self.s.protocol)
            self._reset()
            self.s.auto, self.s.protocol = keep_protocol
            return ["OK"]
        if c == "I":
            return [VERSION]
        if c == "#OBDSIM":
            # Simulator-only identification; a real ELM327 answers "?". The app allows test writes
            # (clear DTCs) only after this handshake, never on a plain TCP adapter.
            return [SIM_IDENT]
        if c == "@1":
            return [DEVICE_DESCRIPTION]
        if c == "RV":
            return [f"{getattr(self.backend, 'battery_voltage', 12.6):.1f}V"]
        if len(c) == 2 and c[0] in "ELSH" and c[1] in "01":
            setattr(self.s, {"E": "echo", "L": "linefeed", "S": "spaces", "H": "headers"}[c[0]], c[1] == "1")
            return ["OK"]
        if c.startswith("SP") or c.startswith("TP"):
            return self._set_protocol(c[2:])
        if c == "DPN":
            return [("A" if self.s.auto else "") + f"{self.s.protocol:X}"]
        if c == "DP":
            name = PROTOCOL_NAMES.get(self.s.protocol, "AUTO")
            return [f"AUTO, {name}" if self.s.auto and self.s.protocol else name]
        if c.startswith("SH") and len(c) == 5 and HEX_RE.match(c[2:]):
            self.s.header = int(c[2:], 16)
            return ["OK"]
        if NOOP_RE.match(c):
            return ["OK"]
        return ["?"]

    def _set_protocol(self, arg: str) -> list[str]:
        auto = arg.startswith("A")
        digit = arg[1:] if auto else arg
        if len(digit) != 1 or digit not in "0123456789ABC":
            return ["?"]
        p = int(digit, 16)
        self.s.auto = auto or p == 0
        self.s.protocol = 0 if p == 0 else p
        self.s.kline_initialized = False
        return ["OK"]

    # -- OBD requests ---------------------------------------------------------------------

    def _obd(self, c: str) -> list[str]:
        if len(c) % 2 or not HEX_RE.match(c) or len(c) > 14:
            return ["?"]
        request = bytes.fromhex(c)
        prefix: list[str] = []

        vehicle_protocol = self.backend.protocol
        if self.s.protocol == 0:
            # Auto mode, not yet connected: search for the protocol the vehicle speaks.
            prefix = ["SEARCHING..."]
            if not self.backend.bus_active:
                return prefix + ["UNABLE TO CONNECT"]
            self.s.protocol = vehicle_protocol
            self.s.kline_initialized = True
        elif self.s.protocol in KLINE_PROTOCOLS:
            if not self.s.kline_initialized:
                if self.s.protocol != vehicle_protocol or not self.backend.bus_active:
                    return ["BUS INIT: ...ERROR"]
                self.s.kline_initialized = True
                prefix = ["BUS INIT: ...OK"]
        elif self.s.protocol == CAN_PROTOCOL:
            if vehicle_protocol != CAN_PROTOCOL or not self.backend.bus_active:
                return ["CAN ERROR"]
        else:
            return ["UNABLE TO CONNECT"]

        header = None if self.s.header == FUNCTIONAL_HEADER else self.s.header
        responses = self.backend.respond(request, header)
        if not responses:
            return prefix + ["NO DATA"]
        lines: list[str] = []
        for resp in responses:
            lines.extend(self._format(resp))
        return prefix + lines

    def _hex(self, data: bytes) -> str:
        return (data.hex(" ") if self.s.spaces else data.hex()).upper()

    def _format(self, response: Response) -> list[str]:
        can_id, payload = response
        if self.s.protocol in KLINE_PROTOCOLS:
            return self._format_kline(can_id, payload)
        frames = segment(payload)
        sep = " " if self.s.spaces else ""
        if self.s.headers:
            return [f"{can_id:03X}{sep}{self._hex(f)}" for f in frames]
        if len(frames) == 1:
            return [self._hex(payload)]
        lines = [f"{len(payload):03X}"]
        for i, f in enumerate(frames):
            data = f[2:] if i == 0 else f[1:]
            lines.append(f"{i % 16:X}:{sep}{self._hex(data)}")
        return lines

    def _format_kline(self, can_id: int, payload: bytes) -> list[str]:
        index = can_id - 0x7E8 if 0x7E8 <= can_id <= 0x7EF else 0
        source = 0x10 + 8 * index
        lines = []
        for msg in kline_messages(payload):
            if not self.s.headers:
                lines.append(self._hex(msg))
                continue
            if self.s.protocol == 3:
                header = bytes([0x48, 0x6B, source])  # ISO 9141-2
            else:
                header = bytes([0x80 | len(msg), 0xF1, source])  # ISO 14230 format byte with length
            frame = header + msg
            lines.append(self._hex(frame + bytes([sum(frame) & 0xFF])))
        return lines


def kline_messages(payload: bytes) -> list[bytes]:
    """Splits a CAN-style response payload into K-Line messages (at most 7 data bytes each)."""
    sid = payload[0]
    if sid in (0x43, 0x47, 0x4A):
        # CAN form: <sid> <count> <pairs>; K-Line: 3 DTC slots per message, 00 00 padded, no count.
        pairs = [payload[i : i + 2] for i in range(2, len(payload), 2)] or []
        messages = []
        for i in range(0, max(len(pairs), 1), 3):
            chunk = b"".join(pairs[i : i + 3])
            messages.append(bytes([sid]) + chunk + bytes(6 - len(chunk)))
        return messages
    if sid == 0x49 and len(payload) > 7 and payload[1] != 0x00:
        # CAN form: 49 <pid> <NODI> <data>; K-Line: 49 <pid> <seq> <4 bytes>, sequence from 1.
        pid, data = payload[1], payload[3:]
        pad = (-len(data)) % 4
        # VIN is NUL padded in front (17 -> 20 bytes); other items at the end.
        data = bytes(pad) + data if pid == 0x02 else data + bytes(pad)
        return [bytes([0x49, pid, seq]) + data[(seq - 1) * 4 : seq * 4] for seq in range(1, len(data) // 4 + 1)]
    return [payload]
