"""K-Line (ISO 9141-2 / ISO 14230 KWP) emulation in the ELM327 front end."""

import pytest

from obdsim.config import load_config
from obdsim.ecu import EcuBackend
from obdsim.elm import Elm327, kline_messages


def make(protocol: int, ignition: bool = True) -> Elm327:
    cfg = load_config(None)
    cfg.vehicle.protocol = protocol
    cfg.vehicle.ignition = ignition
    elm = Elm327(EcuBackend.from_config(cfg))
    elm.handle_line("ATE0")
    return elm


def cmd(elm: Elm327, line: str) -> str:
    return elm.handle_line(line)


def test_auto_search_finds_kwp_fast():
    elm = make(5)
    assert cmd(elm, "010C") == "SEARCHING...\r41 0C 1A F8\r\r>"
    assert cmd(elm, "ATDPN") == "A5\r\r>"


def test_fixed_protocol_prints_bus_init_once():
    elm = make(4)
    cmd(elm, "ATSP4")
    assert cmd(elm, "010D") == "BUS INIT: ...OK\r41 0D 00\r\r>"
    assert cmd(elm, "010D") == "41 0D 00\r\r>"


def test_bus_init_error_when_ignition_off():
    elm = make(5, ignition=False)
    cmd(elm, "ATSP5")
    assert cmd(elm, "0100") == "BUS INIT: ...ERROR\r\r>"
    elm = make(5, ignition=False)
    assert cmd(elm, "0100") == "SEARCHING...\rUNABLE TO CONNECT\r\r>"


def test_protocol_mismatch():
    elm = make(3)
    cmd(elm, "ATSP6")
    assert cmd(elm, "0100") == "CAN ERROR\r\r>"
    elm = make(6)
    cmd(elm, "ATSP5")
    assert cmd(elm, "0100") == "BUS INIT: ...ERROR\r\r>"


def test_kwp_headers_and_checksum():
    elm = make(5)
    cmd(elm, "ATH1")
    # 84 F1 10 41 0C 1A F8 + checksum
    body = [0x84, 0xF1, 0x10, 0x41, 0x0C, 0x1A, 0xF8]
    cs = sum(body) & 0xFF
    assert cmd(elm, "010C") == f"SEARCHING...\r84 F1 10 41 0C 1A F8 {cs:02X}\r\r>"


def test_iso9141_headers():
    elm = make(3)
    cmd(elm, "ATH1")
    cmd(elm, "ATS0")
    body = [0x48, 0x6B, 0x10, 0x41, 0x0D, 0x00]
    assert cmd(elm, "010D") == f"SEARCHING...\r486B10410D00{sum(body) & 0xFF:02X}\r\r>"


def test_dtcs_use_three_slots_per_message():
    elm = make(5)
    cmd(elm, "ATSP5")
    assert cmd(elm, "03") == "BUS INIT: ...OK\r43 03 01 04 20 00 00\r\r>"


def test_vin_is_split_into_sequenced_messages():
    elm = make(5)
    out = cmd(elm, "0902").split("\r")
    assert out[0] == "SEARCHING..."
    assert out[1:6] == [
        "49 02 01 00 00 00 31",
        "49 02 02 44 34 47 50",
        "49 02 03 30 30 52 35",
        "49 02 04 35 42 31 32",
        "49 02 05 33 34 35 36",
    ]


@pytest.mark.parametrize(
    "payload,expected",
    [
        (bytes.fromhex("410c1af8"), [bytes.fromhex("410c1af8")]),
        (bytes.fromhex("4300"), [bytes.fromhex("43000000000000")]),
        (
            bytes.fromhex("4304" + "0101" + "0102" + "0103" + "0104"),
            [bytes.fromhex("43" + "0101" + "0102" + "0103"), bytes.fromhex("43" + "0104" + "0000" + "0000")],
        ),
        (bytes.fromhex("490601aabbccdd"), [bytes.fromhex("490601aabbccdd")]),
        (bytes.fromhex("490402" + "41" * 32), [bytes.fromhex("4904" + f"{i:02x}" + "41414141") for i in range(1, 9)]),
    ],
)
def test_kline_messages(payload, expected):
    assert kline_messages(payload) == expected


def test_config_rejects_unsupported_protocol(tmp_path):
    p = tmp_path / "c.yaml"
    p.write_text("vehicle: {protocol: 1}\necus:\n  - {name: e, tx: 0x7E0, rx: 0x7E8}\n")
    with pytest.raises(ValueError):
        load_config(p)
