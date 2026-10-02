import pytest

from obdsim.config import EcuConfig, SimConfig, load_config
from obdsim.ecu import EcuModel, decode_dtc, encode_dtc


def make_ecu(**overrides) -> EcuModel:
    cfg = EcuConfig(
        name="engine",
        tx=0x7E0,
        rx=0x7E8,
        vin="1D4GP00R55B123456",
        pids={"engine_coolant_temp_c": 90, "engine_rpm": 1726, "vehicle_speed_kph": 42},
        dtcs=["P0301", "P0420"],
    )
    for k, v in overrides.items():
        setattr(cfg, k, v)
    return EcuModel(cfg)


def test_mode01_pid00_supported_bitmap():
    # Supported PIDs 05, 0C, 0D -> bitmap 08 18 00 00
    assert make_ecu().handle(bytes([0x01, 0x00])) == bytes([0x41, 0x00, 0x08, 0x18, 0x00, 0x00])


def test_mode01_coolant_rpm_speed():
    ecu = make_ecu()
    assert ecu.handle(bytes([0x01, 0x05])) == bytes([0x41, 0x05, 90 + 40])
    # 1726 rpm * 4 = 6904 = 0x1AF8
    assert ecu.handle(bytes([0x01, 0x0C])) == bytes([0x41, 0x0C, 0x1A, 0xF8])
    assert ecu.handle(bytes([0x01, 0x0D])) == bytes([0x41, 0x0D, 42])


def test_mode01_unsupported_pid_is_silent():
    # Functional OBD requests for unsupported PIDs get no response (ELM prints NO DATA).
    assert make_ecu().handle(bytes([0x01, 0x42])) is None


def test_mode01_malformed_request_is_silent():
    assert make_ecu().handle(bytes([0x01])) is None


def test_mode03_reads_dtcs_with_count():
    assert make_ecu().handle(bytes([0x03])) == bytes([0x43, 0x02, 0x03, 0x01, 0x04, 0x20])


def test_mode03_no_dtcs():
    assert make_ecu(dtcs=[]).handle(bytes([0x03])) == bytes([0x43, 0x00])


def test_mode04_clears_dtcs():
    ecu = make_ecu()
    assert ecu.handle(bytes([0x04])) == bytes([0x44])
    assert ecu.handle(bytes([0x03])) == bytes([0x43, 0x00])


def test_mode09_supported_and_vin():
    ecu = make_ecu()
    assert ecu.handle(bytes([0x09, 0x00])) == bytes([0x49, 0x00, 0x40, 0x00, 0x00, 0x00])
    assert ecu.handle(bytes([0x09, 0x02])) == bytes([0x49, 0x02, 0x01]) + b"1D4GP00R55B123456"


def test_mode09_without_vin():
    ecu = make_ecu(vin=None)
    assert ecu.handle(bytes([0x09, 0x02])) is None
    assert ecu.handle(bytes([0x09, 0x00])) is None


def test_unsupported_service_negative_response():
    # Physical request to an unsupported service -> 7F <sid> 11 (serviceNotSupported)
    assert make_ecu().handle(bytes([0x22, 0xF1, 0x90])) == bytes([0x7F, 0x22, 0x11])


def test_empty_request_is_silent():
    assert make_ecu().handle(b"") is None


@pytest.mark.parametrize(
    "code,raw",
    [("P0301", b"\x03\x01"), ("P0420", b"\x04\x20"), ("C1234", b"\x52\x34"), ("B0001", b"\x80\x01"), ("U3FFF", b"\xff\xff")],
)
def test_dtc_encode_decode(code, raw):
    assert encode_dtc(code) == raw
    assert decode_dtc(raw) == code


@pytest.mark.parametrize("bad", ["P030", "X0301", "P4301", "P03G1"])
def test_dtc_encode_rejects_invalid(bad):
    with pytest.raises(ValueError):
        encode_dtc(bad)


def test_load_default_config():
    cfg = load_config(None)
    assert isinstance(cfg, SimConfig)
    assert cfg.vehicle.ignition is True
    assert cfg.ecus[0].rx == 0x7E8
    assert cfg.ecus[0].vin == "1D4GP00R55B123456"


def test_load_config_from_yaml(tmp_path):
    p = tmp_path / "car.yaml"
    p.write_text(
        "vehicle: {ignition: false, battery_voltage: 11.9}\n"
        "ecus:\n"
        "  - {name: engine, tx: 0x7E0, rx: 0x7E8, pids: {engine_rpm: 800}, dtcs: []}\n"
        "  - {name: trans, tx: 0x7E1, rx: 0x7E9, dtcs: [P0700]}\n"
    )
    cfg = load_config(p)
    assert cfg.vehicle.ignition is False
    assert cfg.vehicle.battery_voltage == 11.9
    assert [e.name for e in cfg.ecus] == ["engine", "trans"]
    assert cfg.ecus[1].vin is None


@pytest.mark.parametrize(
    "yaml_text",
    [
        "ecus: []\n",
        "ecus:\n  - {name: e, tx: 0x7E0, rx: 0x7E8, vin: SHORT}\n",
        "ecus:\n  - {name: e, tx: 0x7E0, rx: 0x7E8, dtcs: [Q0000]}\n",
        "ecus:\n  - {name: e, tx: 0x7E0, rx: 0x7E8, pids: {unknown_pid: 1}}\n",
        "ecus:\n  - {name: e, tx: 0x800, rx: 0x7E8}\n",
    ],
)
def test_load_config_rejects_invalid(tmp_path, yaml_text):
    p = tmp_path / "bad.yaml"
    p.write_text(yaml_text)
    with pytest.raises(ValueError):
        load_config(p)


def test_mode01_multi_pid_request():
    # CAN ECUs answer up to 6 PIDs in one request: 41 <pid> <data> <pid> <data> ...
    ecu = make_ecu()
    assert ecu.handle(bytes([0x01, 0x0C, 0x0D, 0x05])) == bytes([0x41, 0x0C, 0x1A, 0xF8, 0x0D, 42, 0x05, 130])
    # Unsupported PIDs are left out; nothing supported -> no response.
    assert ecu.handle(bytes([0x01, 0x42, 0x0D])) == bytes([0x41, 0x0D, 42])
    assert ecu.handle(bytes([0x01, 0x42, 0x43])) is None
    # More than 6 PIDs is not a valid request.
    assert ecu.handle(bytes([0x01, 0x05, 0x0C, 0x0D, 0x05, 0x0C, 0x0D, 0x05])) is None
