"""Minimal ISO 15765-2 (ISO-TP) framing for classic CAN (8-byte frames, 12-bit length)."""

from __future__ import annotations

MAX_PAYLOAD = 0xFFF


def single_frame(payload: bytes, pad: int | None = None) -> bytes:
    if not 1 <= len(payload) <= 7:
        raise ValueError(f"single frame payload must be 1..7 bytes, got {len(payload)}")
    frame = bytes([len(payload)]) + payload
    return _pad(frame, pad)


def parse_single_frame(frame: bytes) -> bytes | None:
    """Returns the payload of a single frame, or None if `frame` is not a valid SF."""
    if not frame or frame[0] >> 4 != 0:
        return None
    length = frame[0] & 0x0F
    if length == 0 or length > 7 or len(frame) < 1 + length:
        return None
    return bytes(frame[1 : 1 + length])


def first_frame(payload: bytes) -> bytes:
    n = len(payload)
    return bytes([0x10 | (n >> 8), n & 0xFF]) + payload[:6]


def consecutive_frames(payload: bytes) -> list[bytes]:
    frames = []
    seq = 1
    for i in range(6, len(payload), 7):
        frames.append(bytes([0x20 | seq]) + payload[i : i + 7])
        seq = (seq + 1) % 16
    return frames


def segment(payload: bytes, pad: int | None = None) -> list[bytes]:
    """Splits a payload into SF, or FF + CFs. The last CF is padded when `pad` is given."""
    if len(payload) > MAX_PAYLOAD:
        raise ValueError(f"payload too long for classic ISO-TP: {len(payload)}")
    if len(payload) <= 7:
        return [single_frame(payload, pad)]
    frames = [first_frame(payload), *consecutive_frames(payload)]
    return [_pad(f, pad) for f in frames]


def _pad(frame: bytes, pad: int | None) -> bytes:
    if pad is None:
        return frame
    return frame + bytes([pad]) * (8 - len(frame))
