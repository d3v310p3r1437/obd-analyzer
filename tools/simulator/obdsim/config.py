"""YAML configuration for the simulated vehicle."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from importlib import resources
from pathlib import Path
from typing import Any

import yaml

# Config key -> Mode 01 PID. Extend together with ecu.py encoders.
PID_KEYS: dict[str, int] = {
    "engine_coolant_temp_c": 0x05,
    "engine_rpm": 0x0C,
    "vehicle_speed_kph": 0x0D,
}

SUPPORTED_PROTOCOLS = {3, 4, 5, 6}

VIN_RE = re.compile(r"^[A-HJ-NPR-Z0-9]{17}$")
DTC_RE = re.compile(r"^[PCBU][0-3][0-9A-F]{3}$")


@dataclass
class VehicleConfig:
    ignition: bool = True
    battery_voltage: float = 12.6
    # ELM protocol number: 6 = ISO 15765-4 CAN 11/500; 3 = ISO 9141-2; 4/5 = ISO 14230 KWP (slow/fast init)
    protocol: int = 6


@dataclass
class EcuConfig:
    name: str
    tx: int
    rx: int
    vin: str | None = None
    pids: dict[str, float] = field(default_factory=dict)
    dtcs: list[str] = field(default_factory=list)


@dataclass
class SimConfig:
    vehicle: VehicleConfig
    ecus: list[EcuConfig]


def _parse_ecu(raw: dict[str, Any]) -> EcuConfig:
    try:
        ecu = EcuConfig(
            name=str(raw["name"]),
            tx=int(raw["tx"]),
            rx=int(raw["rx"]),
            vin=raw.get("vin"),
            pids=dict(raw.get("pids") or {}),
            dtcs=list(raw.get("dtcs") or []),
        )
    except (KeyError, TypeError) as exc:
        raise ValueError(f"invalid ecu entry: {raw!r}") from exc
    for can_id in (ecu.tx, ecu.rx):
        if not 0 <= can_id <= 0x7FF:
            raise ValueError(f"{ecu.name}: CAN id {can_id:#x} is not 11-bit")
    if ecu.vin is not None and not VIN_RE.match(ecu.vin):
        raise ValueError(f"{ecu.name}: invalid VIN")
    for code in ecu.dtcs:
        if not DTC_RE.match(code):
            raise ValueError(f"{ecu.name}: invalid DTC {code!r}")
    for key in ecu.pids:
        if key not in PID_KEYS:
            raise ValueError(f"{ecu.name}: unknown pid key {key!r} (known: {sorted(PID_KEYS)})")
    return ecu


def parse_config(data: dict[str, Any]) -> SimConfig:
    vehicle_raw = data.get("vehicle") or {}
    vehicle = VehicleConfig(
        ignition=bool(vehicle_raw.get("ignition", True)),
        battery_voltage=float(vehicle_raw.get("battery_voltage", 12.6)),
        protocol=int(vehicle_raw.get("protocol", 6)),
    )
    if vehicle.protocol not in SUPPORTED_PROTOCOLS:
        raise ValueError(f"vehicle.protocol must be one of {sorted(SUPPORTED_PROTOCOLS)}")
    ecus = [_parse_ecu(e) for e in (data.get("ecus") or [])]
    if not ecus:
        raise ValueError("config must define at least one ECU")
    return SimConfig(vehicle=vehicle, ecus=ecus)


def load_config(path: str | Path | None) -> SimConfig:
    """Loads a YAML config; `None` loads the bundled `configs/default.yaml`."""
    if path is None:
        text = resources.files("obdsim").joinpath("configs/default.yaml").read_text(encoding="utf-8")
    else:
        text = Path(path).read_text(encoding="utf-8")
    data = yaml.safe_load(text)
    if not isinstance(data, dict):
        raise ValueError("config root must be a mapping")
    return parse_config(data)
