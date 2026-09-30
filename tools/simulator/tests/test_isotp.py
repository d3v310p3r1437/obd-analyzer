import pytest

from obdsim.isotp import consecutive_frames, first_frame, parse_single_frame, segment, single_frame


def test_single_frame_roundtrip():
    frame = single_frame(bytes([0x41, 0x0C, 0x1A, 0xF8]))
    assert frame == bytes([0x04, 0x41, 0x0C, 0x1A, 0xF8])
    assert parse_single_frame(frame) == bytes([0x41, 0x0C, 0x1A, 0xF8])


def test_single_frame_padding():
    assert single_frame(b"\x01\x0c", pad=0xAA) == bytes([0x02, 0x01, 0x0C, 0xAA, 0xAA, 0xAA, 0xAA, 0xAA])


def test_parse_single_frame_ignores_padding():
    assert parse_single_frame(bytes([0x02, 0x01, 0x0C, 0x55, 0x55, 0x55, 0x55, 0x55])) == b"\x01\x0c"


@pytest.mark.parametrize("frame", [b"", bytes([0x10, 0x14]), bytes([0x00]), bytes([0x05, 0x01])])
def test_parse_single_frame_rejects(frame):
    assert parse_single_frame(frame) is None


def test_segment_short_payload_is_single_frame():
    assert segment(b"\x41\x0d\x00") == [bytes([0x03, 0x41, 0x0D, 0x00])]


def test_segment_vin_payload():
    payload = bytes([0x49, 0x02, 0x01]) + b"1D4GP00R55B123456"  # 20 bytes
    frames = segment(payload)
    assert frames[0] == bytes([0x10, 0x14, 0x49, 0x02, 0x01]) + b"1D4"
    assert frames[1] == bytes([0x21]) + b"GP00R55"
    assert frames[2] == bytes([0x22]) + b"B123456"
    assert len(frames) == 3


def test_first_and_consecutive_frames_sequence_wraps():
    payload = bytes(range(6 + 7 * 17))
    ff = first_frame(payload)
    assert ff[:2] == bytes([0x10, len(payload)])
    cfs = consecutive_frames(payload)
    # Sequence numbers run 1..15, then wrap to 0.
    assert [cf[0] for cf in cfs] == [0x20 | ((i + 1) % 16) for i in range(17)]


def test_segment_rejects_too_long():
    with pytest.raises(ValueError):
        segment(bytes(4096))


def test_single_frame_rejects_too_long():
    with pytest.raises(ValueError):
        single_frame(bytes(8))
