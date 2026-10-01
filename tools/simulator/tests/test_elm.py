import pytest

from obdsim.config import load_config
from obdsim.ecu import EcuBackend
from obdsim.elm import Elm327


@pytest.fixture
def elm() -> Elm327:
    return Elm327(EcuBackend.from_config(load_config(None)))


def cmd(elm: Elm327, line: str) -> str:
    return elm.handle_line(line)


def quiet(elm: Elm327) -> Elm327:
    """Echo off, linefeeds off (typical client init)."""
    cmd(elm, "ATE0")
    cmd(elm, "ATL0")
    return elm


def test_atz_identifies_as_elm327_v15(elm):
    out = cmd(elm, "ATZ")
    assert "ELM327 v1.5" in out
    assert out.endswith(">")


def test_echo_on_by_default_then_off(elm):
    assert cmd(elm, "ATI").startswith("ATI\r")
    assert cmd(elm, "ATE0") == "ATE0\rOK\r\r>"
    assert cmd(elm, "ATI") == "ELM327 v1.5\r\r>"


def test_linefeeds(elm):
    quiet(elm)
    assert cmd(elm, "ATL1") == "OK\r\n\r\n>"
    assert cmd(elm, "ATI") == "ELM327 v1.5\r\n\r\n>"


def test_commands_are_case_and_space_insensitive(elm):
    quiet(elm)
    assert cmd(elm, "at s0") == "OK\r\r>"
    assert cmd(elm, "a t h 1") == "OK\r\r>"


def test_unknown_command(elm):
    quiet(elm)
    assert cmd(elm, "ATXYZ") == "?\r\r>"
    assert cmd(elm, "01ZZ") == "?\r\r>"
    assert cmd(elm, "010") == "?\r\r>"


def test_empty_line_just_prompts(elm):
    quiet(elm)
    assert cmd(elm, "") == ">"


def test_protocol_auto_search_then_dpn(elm):
    quiet(elm)
    assert cmd(elm, "ATSP0") == "OK\r\r>"
    assert cmd(elm, "ATDPN") == "A0\r\r>"
    assert cmd(elm, "010C") == "SEARCHING...\r41 0C 1A F8\r\r>"
    assert cmd(elm, "ATDPN") == "A6\r\r>"
    assert cmd(elm, "ATDP") == "AUTO, ISO 15765-4 (CAN 11/500)\r\r>"
    # Only the first request after reset searches.
    assert cmd(elm, "010C") == "41 0C 1A F8\r\r>"


def test_fixed_protocol(elm):
    quiet(elm)
    assert cmd(elm, "ATSP6") == "OK\r\r>"
    assert cmd(elm, "ATDPN") == "6\r\r>"
    assert cmd(elm, "010D") == "41 0D 00\r\r>"


def test_unsupported_protocol_gives_unable_to_connect(elm):
    quiet(elm)
    assert cmd(elm, "ATSP1") == "OK\r\r>"  # J1850 is not emulated
    assert cmd(elm, "0100") == "UNABLE TO CONNECT\r\r>"


def test_headers_and_spaces(elm):
    quiet(elm)
    cmd(elm, "ATSP6")
    cmd(elm, "ATH1")
    assert cmd(elm, "010C") == "7E8 04 41 0C 1A F8\r\r>"
    cmd(elm, "ATS0")
    assert cmd(elm, "010C") == "7E804410C1AF8\r\r>"
    cmd(elm, "ATH0")
    assert cmd(elm, "010C") == "410C1AF8\r\r>"


def test_no_data_for_unsupported_pid(elm):
    quiet(elm)
    cmd(elm, "ATSP6")
    assert cmd(elm, "0142") == "NO DATA\r\r>"


def test_vin_multiframe_without_headers(elm):
    quiet(elm)
    cmd(elm, "ATSP6")
    assert cmd(elm, "0902") == (
        "014\r"
        "0: 49 02 01 31 44 34\r"
        "1: 47 50 30 30 52 35 35\r"
        "2: 42 31 32 33 34 35 36\r\r>"
    )


def test_vin_multiframe_with_headers(elm):
    quiet(elm)
    cmd(elm, "ATSP6")
    cmd(elm, "ATH1")
    assert cmd(elm, "0902") == (
        "7E8 10 14 49 02 01 31 44 34\r"
        "7E8 21 47 50 30 30 52 35 35\r"
        "7E8 22 42 31 32 33 34 35 36\r\r>"
    )


def test_read_and_clear_dtcs(elm):
    quiet(elm)
    cmd(elm, "ATSP6")
    assert cmd(elm, "03") == "43 02 03 01 04 20\r\r>"
    assert cmd(elm, "04") == "44\r\r>"
    assert cmd(elm, "03") == "43 00\r\r>"


def test_ignition_off_gives_unable_to_connect():
    cfg = load_config(None)
    cfg.vehicle.ignition = False
    elm = quiet(Elm327(EcuBackend.from_config(cfg)))
    assert cmd(elm, "010C") == "SEARCHING...\rUNABLE TO CONNECT\r\r>"
    # AT commands still work with ignition off.
    assert cmd(elm, "ATRV") == "12.6V\r\r>"


def test_atz_resets_settings(elm):
    quiet(elm)
    cmd(elm, "ATH1")
    cmd(elm, "ATZ")
    # echo is back on after reset
    assert cmd(elm, "ATI") == "ATI\rELM327 v1.5\r\r>"


def test_misc_setting_commands_ok(elm):
    quiet(elm)
    for c in ["ATAT1", "ATST32", "ATCAF1", "ATSH7E0", "ATM0"]:
        assert cmd(elm, c) == "OK\r\r>", c
    assert cmd(elm, "AT@1") == "OBDII to RS232 Interpreter\r\r>"
    # ATD restores defaults (echo back on) but keeps the protocol.
    cmd(elm, "ATSP6")
    assert cmd(elm, "ATD") == "OK\r\r>"
    assert cmd(elm, "ATDPN") == "ATDPN\r6\r\r>"
    assert cmd(elm, "ATWS") == "ATWS\rELM327 v1.5\r\r>"


def test_multiple_ecus_respond():
    cfg = load_config(None)
    from obdsim.config import EcuConfig

    cfg.ecus.append(EcuConfig(name="trans", tx=0x7E1, rx=0x7E9, dtcs=["P0700"]))
    elm = quiet(Elm327(EcuBackend.from_config(cfg)))
    cmd(elm, "ATSP6")
    cmd(elm, "ATH1")
    assert cmd(elm, "03") == "7E8 06 43 02 03 01 04 20\r7E9 04 43 01 07 00\r\r>"
    # Physical addressing via ATSH only reaches the matching ECU.
    cmd(elm, "ATSH7E1")
    assert cmd(elm, "03") == "7E9 04 43 01 07 00\r\r>"
    cmd(elm, "ATSH7DF")
    assert cmd(elm, "03").count("\r7E") == 1


def test_obdsim_identification_command(elm):
    """AT#OBDSIM lets the app tell the simulator apart from a real Wi-Fi ELM327 (which answers '?')."""
    quiet(elm)
    assert cmd(elm, "AT#OBDSIM") == "OBDSIM v0.1\r\r>"
    assert cmd(elm, "at #obdsim") == "OBDSIM v0.1\r\r>"
