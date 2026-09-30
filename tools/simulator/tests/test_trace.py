import pytest

from obdsim.elm import Elm327
from obdsim.trace import TraceBackend, parse_trace

TRACE = """\
# obdsim trace v1 (synthetic example)
# meta: protocol=6
> 01 0C
< 7E8 41 0C 0B B8
> 01 0C
< 7E8 41 0C 0F A0
> 03
< 7E8 43 01 01 33
< 7E9 43 00
> 01 42
"""


def test_parse_trace():
    exchanges = parse_trace(TRACE)
    assert len(exchanges) == 4
    assert exchanges[0].request == bytes([0x01, 0x0C])
    assert exchanges[0].responses == [(0x7E8, bytes([0x41, 0x0C, 0x0B, 0xB8]))]
    assert exchanges[2].responses[1] == (0x7E9, bytes([0x43, 0x00]))
    assert exchanges[3].responses == []


@pytest.mark.parametrize(
    "bad",
    ["< 7E8 41 0C\n", "> 01 0C\n< 7E8\n", "> 0G\n", "? 01\n", "> 01 0C\n< XYZ 41\n"],
)
def test_parse_trace_rejects_malformed(bad):
    with pytest.raises(ValueError):
        parse_trace(bad)


def test_replay_returns_responses_in_order_and_cycles():
    backend = TraceBackend(parse_trace(TRACE))
    assert backend.respond(bytes([0x01, 0x0C]), None) == [(0x7E8, bytes([0x41, 0x0C, 0x0B, 0xB8]))]
    assert backend.respond(bytes([0x01, 0x0C]), None) == [(0x7E8, bytes([0x41, 0x0C, 0x0F, 0xA0]))]
    assert backend.respond(bytes([0x01, 0x0C]), None) == [(0x7E8, bytes([0x41, 0x0C, 0x0B, 0xB8]))]


def test_replay_unknown_request_is_silent():
    backend = TraceBackend(parse_trace(TRACE))
    assert backend.respond(bytes([0x01, 0x05]), None) == []


def test_replay_through_elm():
    elm = Elm327(TraceBackend(parse_trace(TRACE)))
    elm.handle_line("ATE0")
    elm.handle_line("ATSP6")
    elm.handle_line("ATH1")
    assert elm.handle_line("03") == "7E8 04 43 01 01 33\r7E9 02 43 00\r\r>"
    assert elm.handle_line("0142") == "NO DATA\r\r>"


def test_replay_respects_physical_header():
    backend = TraceBackend(parse_trace(TRACE))
    assert backend.respond(bytes([0x03]), 0x7E1) == [(0x7E9, bytes([0x43, 0x00]))]


def test_example_trace_file_parses():
    from pathlib import Path

    path = Path(__file__).resolve().parents[1] / "traces" / "example" / "synthetic-basic.log"
    exchanges = parse_trace(path.read_text())
    assert any(e.request == bytes([0x09, 0x02]) for e in exchanges)
