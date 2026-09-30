"""ECU emulator over a CAN bus.

Uses python-can's in-process `virtual` interface so it runs anywhere (CI, Windows, macOS).
`test_socketcan_vcan0` exercises a real Linux `vcan0` and is skipped when it is not available.
"""

import threading

import can
import pytest

from obdsim.config import load_config
from obdsim.ecu import EcuBackend
from obdsim.vcan import CanEcuServer, FUNCTIONAL_ID


def _recv(bus: can.BusABC, timeout: float = 1.0) -> can.Message:
    msg = bus.recv(timeout)
    assert msg is not None, "no CAN frame received"
    return msg


@pytest.fixture
def buses():
    channel = f"obdsim-test-{threading.get_ident()}-{id(object())}"
    ecu_bus = can.Bus(interface="virtual", channel=channel, receive_own_messages=False)
    tester = can.Bus(interface="virtual", channel=channel, receive_own_messages=False)
    server = CanEcuServer(EcuBackend.from_config(load_config(None)), ecu_bus)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield tester
    server.stop()
    thread.join(timeout=2)
    tester.shutdown()
    ecu_bus.shutdown()


def test_single_frame_rpm(buses):
    buses.send(can.Message(arbitration_id=FUNCTIONAL_ID, data=[0x02, 0x01, 0x0C, 0, 0, 0, 0, 0], is_extended_id=False))
    msg = _recv(buses)
    assert msg.arbitration_id == 0x7E8
    assert bytes(msg.data[:5]) == bytes([0x04, 0x41, 0x0C, 0x1A, 0xF8])
    assert msg.dlc == 8  # padded frame


def test_physical_request(buses):
    buses.send(can.Message(arbitration_id=0x7E0, data=[0x01, 0x03, 0, 0, 0, 0, 0, 0], is_extended_id=False))
    msg = _recv(buses)
    assert msg.arbitration_id == 0x7E8
    assert bytes(msg.data[:7]) == bytes([0x06, 0x43, 0x02, 0x03, 0x01, 0x04, 0x20])


def test_vin_multiframe_with_flow_control(buses):
    buses.send(can.Message(arbitration_id=FUNCTIONAL_ID, data=[0x02, 0x09, 0x02, 0, 0, 0, 0, 0], is_extended_id=False))
    ff = _recv(buses)
    assert ff.data[0] == 0x10 and ff.data[1] == 0x14
    payload = bytearray(ff.data[2:8])
    buses.send(can.Message(arbitration_id=0x7E0, data=[0x30, 0x00, 0x00, 0, 0, 0, 0, 0], is_extended_id=False))
    seq = 1
    while len(payload) < 0x14:
        cf = _recv(buses)
        assert cf.data[0] == 0x20 | seq
        payload.extend(cf.data[1:8])
        seq = (seq + 1) % 16
    assert bytes(payload[:0x14]) == bytes([0x49, 0x02, 0x01]) + b"1D4GP00R55B123456"


def test_multiframe_aborts_without_flow_control(buses):
    buses.send(can.Message(arbitration_id=FUNCTIONAL_ID, data=[0x02, 0x09, 0x02, 0, 0, 0, 0, 0], is_extended_id=False))
    assert _recv(buses).data[0] == 0x10
    # No FC sent -> ECU must not send consecutive frames.
    assert buses.recv(1.5) is None
    # ...and it still serves the next request.
    buses.send(can.Message(arbitration_id=FUNCTIONAL_ID, data=[0x02, 0x01, 0x0D, 0, 0, 0, 0, 0], is_extended_id=False))
    assert bytes(_recv(buses).data[:4]) == bytes([0x03, 0x41, 0x0D, 0x00])


def test_ignores_unrelated_ids(buses):
    buses.send(can.Message(arbitration_id=0x123, data=[0x02, 0x01, 0x0C], is_extended_id=False))
    assert buses.recv(0.3) is None


def _vcan0_available() -> bool:
    try:
        bus = can.Bus(interface="socketcan", channel="vcan0")
    except Exception:
        return False
    bus.shutdown()
    return True


@pytest.mark.skipif(not _vcan0_available(), reason="Linux vcan0 not available")
def test_socketcan_vcan0():
    ecu_bus = can.Bus(interface="socketcan", channel="vcan0")
    tester = can.Bus(interface="socketcan", channel="vcan0")
    server = CanEcuServer(EcuBackend.from_config(load_config(None)), ecu_bus)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        tester.send(can.Message(arbitration_id=FUNCTIONAL_ID, data=[0x02, 0x01, 0x0D, 0, 0, 0, 0, 0], is_extended_id=False))
        msg = _recv(tester)
        assert bytes(msg.data[:4]) == bytes([0x03, 0x41, 0x0D, 0x00])
    finally:
        server.stop()
        thread.join(timeout=2)
        tester.shutdown()
        ecu_bus.shutdown()
