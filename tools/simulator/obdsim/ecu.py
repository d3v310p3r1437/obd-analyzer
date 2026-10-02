"""Simulated OBD-II ECUs.

A *backend* answers a diagnostic request payload (ISO-TP de-segmented) with zero or more ECU
responses. Both the ELM327 emulator and the CAN server sit on top of the same backend interface,
so a YAML-configured vehicle and a recorded trace are interchangeable.
"""

from __future__ import annotations

import threading
from typing import Protocol

from .config import PID_KEYS, EcuConfig, SimConfig

Response = tuple[int, bytes]  # (response CAN id, payload)

DTC_LETTERS = "PCBU"


class Backend(Protocol):
    @property
    def bus_active(self) -> bool:
        """False when the vehicle bus is silent (e.g. ignition off)."""
        ...

    @property
    def protocol(self) -> int:
        """ELM protocol number the vehicle speaks (6 = CAN 11/500, 3/4/5 = K-Line)."""
        ...

    def respond(self, request: bytes, header: int | None) -> list[Response]:
        """`header` None = functional broadcast (0x7DF); otherwise physical request id."""
        ...


def encode_dtc(code: str) -> bytes:
    if len(code) != 5 or code[0] not in DTC_LETTERS:
        raise ValueError(f"invalid DTC {code!r}")
    try:
        d1 = int(code[1], 16)
        rest = int(code[2:], 16)
    except ValueError as exc:
        raise ValueError(f"invalid DTC {code!r}") from exc
    if d1 > 3:
        raise ValueError(f"invalid DTC {code!r}")
    b0 = (DTC_LETTERS.index(code[0]) << 6) | (d1 << 4) | (rest >> 8)
    return bytes([b0, rest & 0xFF])


def decode_dtc(raw: bytes) -> str:
    b0, b1 = raw[0], raw[1]
    return f"{DTC_LETTERS[b0 >> 6]}{(b0 >> 4) & 0x3}{b0 & 0xF:X}{b1:02X}"


def _clamp_u8(value: float) -> int:
    return max(0, min(255, round(value)))


def _encode_pid(pid: int, value: float) -> bytes:
    if pid == 0x05:
        return bytes([_clamp_u8(value + 40)])
    if pid == 0x0C:
        raw = max(0, min(0xFFFF, round(value * 4)))
        return bytes([raw >> 8, raw & 0xFF])
    if pid == 0x0D:
        return bytes([_clamp_u8(value)])
    raise AssertionError(f"no encoder for PID {pid:#x}")  # guarded by config validation


def _supported_bitmap(pids: set[int], base: int) -> bytes:
    bits = 0
    for pid in pids:
        if base < pid <= base + 0x20:
            bits |= 1 << (32 - (pid - base))
    return bits.to_bytes(4, "big")


class EcuModel:
    """One ECU answering OBD-II services 01, 03, 04, 09."""

    def __init__(self, config: EcuConfig) -> None:
        self.config = config
        self.dtcs = list(config.dtcs)

    def _pid_values(self) -> dict[int, float]:
        return {PID_KEYS[k]: v for k, v in self.config.pids.items()}

    def handle(self, request: bytes) -> bytes | None:
        if not request:
            return None
        sid = request[0]
        if sid == 0x01:
            return self._mode01(request)
        if sid == 0x03:
            return bytes([0x43, len(self.dtcs)]) + b"".join(encode_dtc(c) for c in self.dtcs)
        if sid == 0x04:
            self.dtcs.clear()
            return bytes([0x44])
        if sid == 0x09:
            return self._mode09(request)
        return bytes([0x7F, sid, 0x11])  # serviceNotSupported

    def _mode01(self, request: bytes) -> bytes | None:
        # CAN ECUs accept up to 6 PIDs per request and answer the supported ones in order.
        pids = request[1:]
        if not 1 <= len(pids) <= 6:
            return None
        values = self._pid_values()
        out = bytearray([0x41])
        for pid in pids:
            if pid == 0x00:
                out += bytes([0x00]) + _supported_bitmap(set(values), 0x00)
            elif pid in values:
                out += bytes([pid]) + _encode_pid(pid, values[pid])
        return bytes(out) if len(out) > 1 else None

    def _mode09(self, request: bytes) -> bytes | None:
        if len(request) != 2 or self.config.vin is None:
            return None
        pid = request[1]
        if pid == 0x00:
            return bytes([0x49, 0x00]) + _supported_bitmap({0x02}, 0x00)
        if pid == 0x02:
            return bytes([0x49, 0x02, 0x01]) + self.config.vin.encode("ascii")
        return None


class EcuBackend:
    """Backend built from a YAML-configured vehicle."""

    def __init__(self, ecus: list[EcuModel], ignition: bool, battery_voltage: float, protocol: int = 6) -> None:
        self.ecus = ecus
        self.ignition = ignition
        self.battery_voltage = battery_voltage
        self.protocol = protocol
        self._lock = threading.Lock()

    @classmethod
    def from_config(cls, config: SimConfig) -> EcuBackend:
        return cls(
            [EcuModel(e) for e in config.ecus],
            ignition=config.vehicle.ignition,
            battery_voltage=config.vehicle.battery_voltage,
            protocol=config.vehicle.protocol,
        )

    @property
    def bus_active(self) -> bool:
        return self.ignition

    def respond(self, request: bytes, header: int | None) -> list[Response]:
        if not self.ignition:
            return []
        out: list[Response] = []
        with self._lock:
            for ecu in self.ecus:
                if header is not None and header != ecu.config.tx:
                    continue
                payload = ecu.handle(request)
                if payload is not None:
                    out.append((ecu.config.rx, payload))
        return out
