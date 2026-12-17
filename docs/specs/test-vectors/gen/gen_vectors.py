"""Independent reference generator for the command-protocol golden vectors.

Uses only Python stdlib (hmac, hashlib, json, base64) and `cryptography` (HKDF, ECDSA P-256), so the
TypeScript (@noble) and C (mbedTLS/PSA) implementations are checked against a third implementation
rather than against themselves.

    docker run --rm -v "$PWD/docs/specs/test-vectors:/tv" -w /tv python:3.11-slim \
      sh -c "pip install -q cryptography==44.* && python gen/gen_vectors.py"

Re-running must not change existing vectors (asserted below). All keys here are TEST keys.
"""

from __future__ import annotations

import base64
import copy
import hashlib
import hmac
import json
from pathlib import Path

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

OUT = Path(__file__).resolve().parents[1]

# --- shared test identity (from docs/specs/command-protocol.md §5) -------------------------------
K_DEV = bytes(range(32))
DEVICE_ID = "OBDA0000000001"
OTHER_DEVICE_ID = "OBDA0000000002"
USER_ID = "u_7f3a"
EPOCH = 1
KID = "7f3a1"

# P-256 private key from RFC 6979 appendix A.2.5 — public test key, never use in production.
SERVER_SK = bytes.fromhex("c9afa9d845ba75166b5c215767b1d6934e50c3db36e89b127b8a622b120f6721")
# SHA-256("obd-analyzer test-vectors other server key") — public test key, never use in production.
OTHER_SK = bytes.fromhex("de704482e26e18e08250c9ea7c7ed36242c90c9549a1c00088c16c523357088a")
# P-256 group order n.
P256_N = 0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def derive_user_key(k_dev: bytes, user_id: str, epoch: int) -> bytes:
    return HKDF(
        algorithm=hashes.SHA256(), length=32, salt=b"OBDA-v1", info=f"sms|{user_id}|{epoch}".encode()
    ).derive(k_dev)


def mac16(key: bytes, domain: str, device_id: str, body: str) -> str:
    msg = f"{domain}|{device_id}|{body}".encode()
    return b64url(hmac.new(key, msg, hashlib.sha256).digest()[:16])


def sms(key: bytes, cmd: str, kid: str, ctr: int, ts: int, device_id: str = DEVICE_ID) -> str:
    body = f"1.{cmd}.{kid}.{ctr}.{ts}"
    return f"{body}.{mac16(key, 'OBDA-SMS', device_id, body)}"


def reply(key: bytes, cmd: str, ctr: int, status: str, data: str, device_id: str = DEVICE_ID) -> str:
    body = f"1.R.{cmd}.{ctr}.{status}.{data}"
    return f"{body}.{mac16(key, 'OBDA-SMS-R', device_id, body)}"


def canonical_json(value: object) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def p256_sign_raw(sk: bytes, message: bytes) -> tuple[int, int]:
    """Deterministic ECDSA (RFC 6979) over SHA-256; returns (r, s) as signed, before low-S."""
    key = ec.derive_private_key(int.from_bytes(sk, "big"), ec.SECP256R1())
    der = key.sign(message, ec.ECDSA(hashes.SHA256(), deterministic_signing=True))
    return decode_dss_signature(der)


def p256_sig_bytes(r: int, s: int) -> bytes:
    return r.to_bytes(32, "big") + s.to_bytes(32, "big")


def p256_sign(sk: bytes, message: bytes) -> bytes:
    """Protocol signature: r || s (64 bytes) with s normalized to the low half (s <= n/2)."""
    r, s = p256_sign_raw(sk, message)
    if s > P256_N // 2:
        s = P256_N - s
    return p256_sig_bytes(r, s)


def p256_pk(sk: bytes) -> bytes:
    """Uncompressed SEC1 public key: 0x04 || X || Y (65 bytes)."""
    key = ec.derive_private_key(int.from_bytes(sk, "big"), ec.SECP256R1())
    return key.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)


def tamper_mac(s: str) -> str:
    # Change the first MAC character: always yields a canonical (but wrong) tag.
    head, _, mac = s.rpartition(".")
    first = "B" if mac[0] != "B" else "C"
    return f"{head}.{first}{mac[1:]}"


# =============================================================================================
# SMS
# =============================================================================================


def build_sms() -> dict:
    k_user = derive_user_key(K_DEV, USER_ID, EPOCH)
    assert k_user.hex() == "5c179a568f4edc81b67a2329375fffd8f9dc0a096ea013ab3628078adb72876d"

    vectors = [
        {"cmd": "LCK", "ctr": 142, "ts": 1727600000},
        {"cmd": "STA", "ctr": 143, "ts": 1727600100},
        {"cmd": "GPS", "ctr": 144, "ts": 0},
    ]
    for v in vectors:
        v["sms"] = sms(k_user, v["cmd"], KID, v["ctr"], v["ts"])
    # Original vectors from the spec must be reproduced exactly.
    assert vectors[0]["sms"] == "1.LCK.7f3a1.142.1727600000.8pzbS0LaU3lMGvKVZPf5Cg"
    assert vectors[1]["sms"] == "1.STA.7f3a1.143.1727600100.jOSrxI47HCpordV2Yp3IBg"
    assert vectors[2]["sms"] == "1.GPS.7f3a1.144.0.yBoH2WLHbucgHVD42gAGNg"

    extra_cmds = [
        {"cmd": "UNL", "ctr": 145, "ts": 1727600200},
        {"cmd": "MFD", "ctr": 146, "ts": 1727600300},
        {"cmd": "MUF", "ctr": 147, "ts": 1727600400},
        {"cmd": "EST", "ctr": 148, "ts": 1727600500},
        {"cmd": "ESP", "ctr": 4294967295, "ts": 4294967295},
    ]
    for v in extra_cmds:
        v["sms"] = sms(k_user, v["cmd"], KID, v["ctr"], v["ts"])

    key_derivation = [
        {"user_id": USER_ID, "epoch": 1, "K_user_hex": k_user.hex()},
        {"user_id": USER_ID, "epoch": 2, "K_user_hex": derive_user_key(K_DEV, USER_ID, 2).hex()},
        {"user_id": "u_0001", "epoch": 1, "K_user_hex": derive_user_key(K_DEV, "u_0001", 1).hex()},
    ]

    replies = [
        {"cmd": "LCK", "ctr": 142, "status": "OK", "data": "-"},
        {"cmd": "STA", "ctr": 143, "status": "OK", "data": "v12.6,L1,E0"},
        {"cmd": "GPS", "ctr": 144, "status": "OK", "data": "47.9184,106.9177"},
        {"cmd": "EST", "ctr": 148, "status": "PRECOND", "data": "-"},
        {"cmd": "UNL", "ctr": 145, "status": "DENIED", "data": "-"},
        {"cmd": "MFD", "ctr": 146, "status": "UNSUPPORTED", "data": "-"},
        {"cmd": "MUF", "ctr": 147, "status": "BUSY", "data": "-"},
        {"cmd": "ESP", "ctr": 149, "status": "ERROR", "data": "-"},
    ]
    for r in replies:
        r["sms"] = reply(k_user, r["cmd"], r["ctr"], r["status"], r["data"])

    base = vectors[0]["sms"]  # LCK, ctr 142, ts 1727600000
    ctx = {"last_ctr": 141, "revoked": False, "clock_trusted": False, "now": 1727600000}

    def neg(name: str, text: str, expect: str, **ctx_overrides) -> dict:
        c = dict(ctx)
        c.update(ctx_overrides)
        return {"name": name, "sms": text, "context": c, "expect": expect}

    k_epoch2 = derive_user_key(K_DEV, USER_ID, 2)
    negative = [
        neg("valid baseline (control)", base, "OK"),
        neg("bad MAC (tampered tag)", tamper_mac(base), "BAD_MAC"),
        neg("bad MAC (tampered command, original tag)", base.replace(".LCK.", ".UNL.", 1), "BAD_MAC"),
        neg("bad MAC (tampered counter, original tag)", base.replace(".142.", ".999.", 1), "BAD_MAC"),
        neg("wrong device_id in MAC", sms(k_user, "LCK", KID, 142, 1727600000, OTHER_DEVICE_ID), "BAD_MAC"),
        neg("key from old/new epoch", sms(k_epoch2, "LCK", KID, 142, 1727600000), "BAD_MAC"),
        neg("replay: ctr equal to last_ctr", base, "REPLAY", last_ctr=142),
        neg("replay: ctr lower than last_ctr", base, "REPLAY", last_ctr=500),
        neg("unknown kid", sms(k_user, "LCK", "zzzz9", 142, 1727600000), "UNKNOWN_KID"),
        neg("revoked kid", base, "REVOKED", revoked=True),
        neg("expired: ts too old with trusted clock", base, "EXPIRED", clock_trusted=True, now=1727600301),
        neg("expired: ts in future with trusted clock", base, "EXPIRED", clock_trusted=True, now=1727599699),
        neg("ts window edge accepted", base, "OK", clock_trusted=True, now=1727600300),
        neg("ts ignored when clock untrusted", base, "OK", clock_trusted=False, now=1),
        neg("ts=0 accepted with trusted clock", vectors[2]["sms"], "OK", clock_trusted=True, now=1727600000, last_ctr=143),
        neg("format: wrong version", "2" + base[1:], "FORMAT"),
        neg("format: unknown command", sms(k_user, "XYZ", KID, 142, 1727600000), "FORMAT"),
        neg("format: lower-case command", base.replace(".LCK.", ".lck.", 1), "FORMAT"),
        neg("format: upper-case kid", base.replace(".7f3a1.", ".7F3A1.", 1), "FORMAT"),
        neg("format: kid too long", sms(k_user, "LCK", "123456789", 142, 1727600000), "FORMAT"),
        neg("format: empty kid", sms(k_user, "LCK", "", 142, 1727600000), "FORMAT"),
        neg("format: ctr leading zero", sms(k_user, "LCK", KID, 142, 1727600000).replace(".142.", ".0142.", 1), "FORMAT"),
        neg("format: ctr > u32", sms(k_user, "LCK", KID, 4294967296, 1727600000), "FORMAT"),
        neg("format: negative ctr", base.replace(".142.", ".-142.", 1), "FORMAT"),
        neg("format: ts not decimal", base.replace(".1727600000.", ".0x10.", 1), "FORMAT"),
        neg("format: missing field", "1.LCK.7f3a1.142." + base.rpartition(".")[2], "FORMAT"),
        neg("format: extra field", base + ".x", "FORMAT"),
        neg("format: mac too short", base[:-1], "FORMAT"),
        neg("format: mac with padding", base + "==", "FORMAT"),
        neg("format: mac standard base64 alphabet", base.rpartition(".")[0] + ".+/" + "A" * 20, "FORMAT"),
        neg("format: mac non-canonical trailing bits", base[:-1] + chr(ord(base[-1]) + 1), "FORMAT"),
        neg("format: trailing newline", base + "\n", "FORMAT"),
        neg("format: leading space", " " + base, "FORMAT"),
        neg("format: empty", "", "FORMAT"),
        neg("format: longer than 160 chars", base + "A" * 140, "FORMAT"),
    ]
    # Sanity: the "non-canonical" mutation must really only differ in unused low bits.
    last = base[-1]
    alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    # 16-byte tag = 22 chars = 132 bits; the last char carries 4 unused bits, so canonical => index % 16 == 0.
    assert alphabet.index(last) % 16 == 0 and alphabet.index(chr(ord(last) + 1)) % 16 == 1

    negative_replies = [
        {"name": "valid baseline (control)", "sms": replies[2]["sms"], "expect": "OK"},
        {"name": "tampered data", "sms": replies[2]["sms"].replace("47.9184", "47.9185"), "expect": "BAD_MAC"},
        {"name": "tampered status", "sms": replies[3]["sms"].replace(".PRECOND.", ".OK.", 1), "expect": "BAD_MAC"},
        {
            "name": "request MAC domain reused as reply",
            "sms": "1.R.LCK.142.OK.-." + mac16(k_user, "OBDA-SMS", DEVICE_ID, "1.R.LCK.142.OK.-"),
            "expect": "BAD_MAC",
        },
        {"name": "wrong device", "sms": reply(k_user, "LCK", 142, "OK", "-", OTHER_DEVICE_ID), "expect": "BAD_MAC"},
        {"name": "unknown status", "sms": reply(k_user, "LCK", 142, "MAYBE", "-"), "expect": "FORMAT"},
        {"name": "empty data", "sms": reply(k_user, "LCK", 142, "OK", ""), "expect": "FORMAT"},
        {"name": "missing R marker", "sms": replies[0]["sms"].replace("1.R.", "1.", 1), "expect": "FORMAT"},
        {"name": "unknown command", "sms": reply(k_user, "XYZ", 142, "OK", "-"), "expect": "FORMAT"},
    ]

    return {
        "K_dev_hex": K_DEV.hex(),
        "device_id": DEVICE_ID,
        "user_id": USER_ID,
        "epoch": EPOCH,
        "kid": KID,
        "K_user_hex": k_user.hex(),
        "vectors": vectors + extra_cmds,
        "key_derivation": key_derivation,
        "reply_vectors": replies,
        "negative_vectors": negative,
        "negative_reply_vectors": negative_replies,
    }


# =============================================================================================
# MQTT (canonical JSON + ECDSA P-256)
# =============================================================================================


def envelope(payload: dict, sk: bytes = SERVER_SK) -> dict:
    return {"payload": payload, "sig": b64url(p256_sign(sk, canonical_json(payload).encode()))}


def build_mqtt() -> dict:
    canonical_cases = [
        {"b": 1, "a": {"d": [3, 2, 1], "c": None}},
        {"s": 'quote " backslash \\ newline \n tab \t ctrl \u0001 del \u007f', "t": True, "f": False},
        {"mn": "Монгол", "emoji": "🚗", "empty": {}, "list": []},
        {"n": -9007199254740991, "z": 0, "p": 9007199254740991},
    ]
    canonical = [{"input": c, "canonical": canonical_json(c)} for c in canonical_cases]

    payloads = [
        {
            "cmd": "LOCK",
            "cmd_id": "3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f",
            "ctr": 1024,
            "device_id": DEVICE_ID,
            "expires_at": 1727600030,
            "issued_at": 1727600000,
            "kid": KID,
            "params": {},
            "v": 1,
        },
        {
            "cmd": "ENGINE_START",
            "cmd_id": "9b2e7c1a-0d3f-4e5a-8b6c-7d8e9f0a1b2c",
            "ctr": 1025,
            "device_id": DEVICE_ID,
            "expires_at": 1727600090,
            "issued_at": 1727600060,
            "kid": KID,
            "params": {"run_minutes": 10},
            "v": 1,
        },
        {
            "cmd": "STATUS",
            "cmd_id": "00000000-0000-4000-8000-000000000000",
            "ctr": 1026,
            "device_id": DEVICE_ID,
            "expires_at": 1727600130,
            "issued_at": 1727600100,
            "kid": KID,
            "params": {},
            "v": 1,
        },
    ]
    vectors = []
    for p in payloads:
        env = envelope(p)
        vectors.append({"payload": p, "canonical": canonical_json(p), "sig": env["sig"], "envelope": canonical_json(env)})

    ctx = {"device_id": DEVICE_ID, "last_ctr": 1000, "clock_trusted": False, "now": 1727600000}
    base = payloads[0]

    def neg(name: str, env: object, expect: str, **ctx_overrides) -> dict:
        c = dict(ctx)
        c.update(ctx_overrides)
        return {"name": name, "envelope": env, "context": c, "expect": expect}

    def with_changes(**changes) -> dict:
        p = copy.deepcopy(base)
        p.update(changes)
        return p

    good = envelope(base)
    tampered = {"payload": with_changes(cmd="UNLOCK"), "sig": good["sig"]}
    extra_field = {"payload": with_changes(extra=1), "sig": good["sig"]}
    sig_bytes = base64.urlsafe_b64decode(good["sig"] + "==")
    flipped = bytes([sig_bytes[0] ^ 0x01]) + sig_bytes[1:]
    r_int = int.from_bytes(sig_bytes[:32], "big")
    s_int = int.from_bytes(sig_bytes[32:], "big")
    high_s = p256_sig_bytes(r_int, P256_N - s_int)  # same signature, malleated to the high half
    negative = [
        neg("valid baseline (control)", good, "OK"),
        neg("tampered payload, original signature", tampered, "BAD_SIGNATURE"),
        neg("extra field, original signature", extra_field, "BAD_SIGNATURE"),
        neg("signature bit flip", {"payload": base, "sig": b64url(flipped)}, "BAD_SIGNATURE"),
        neg("signed by another key", envelope(base, OTHER_SK), "BAD_SIGNATURE"),
        neg("high-S signature (malleated, otherwise valid)", {"payload": base, "sig": b64url(high_s)}, "BAD_SIGNATURE"),
        neg("r = 0", {"payload": base, "sig": b64url(p256_sig_bytes(0, s_int))}, "BAD_SIGNATURE"),
        neg("s = 0", {"payload": base, "sig": b64url(p256_sig_bytes(r_int, 0))}, "BAD_SIGNATURE"),
        neg("r = n", {"payload": base, "sig": b64url(p256_sig_bytes(P256_N, s_int))}, "BAD_SIGNATURE"),
        neg("wrong device_id (validly signed)", envelope(with_changes(device_id=OTHER_DEVICE_ID)), "WRONG_DEVICE"),
        neg("replay: ctr equal to last", good, "REPLAY", last_ctr=1024),
        neg("replay: ctr below last", good, "REPLAY", last_ctr=2000),
        neg("expired with trusted clock", good, "EXPIRED", clock_trusted=True, now=1727600031),
        neg("expiry edge accepted", good, "OK", clock_trusted=True, now=1727600030),
        neg("expiry ignored when clock untrusted", good, "OK", clock_trusted=False, now=1827600000),
        neg("unknown command (validly signed)", envelope(with_changes(cmd="RAW_CAN")), "SCHEMA"),
        neg("wrong protocol version (validly signed)", envelope(with_changes(v=2)), "SCHEMA"),
        neg("missing field (validly signed)", envelope({k: v for k, v in base.items() if k != "cmd_id"}), "SCHEMA"),
        neg("float counter (validly signed)", envelope(with_changes(ctr=1024.5)), "FORMAT"),
        neg("sig not base64url", {"payload": base, "sig": good["sig"][:-2] + "=="}, "FORMAT"),
        neg("sig wrong length", {"payload": base, "sig": good["sig"][:-4]}, "FORMAT"),
        neg("payload not an object", {"payload": "LOCK", "sig": good["sig"]}, "FORMAT"),
        neg("missing sig", {"payload": base}, "FORMAT"),
        neg("envelope extra key", {**good, "x": 1}, "FORMAT"),
    ]

    return {
        "note": (
            "ECDSA P-256 over SHA-256, deterministic (RFC 6979), sig = r || s with s <= n/2. "
            "Public keys are uncompressed SEC1 (65 bytes). Server key is RFC 6979 A.2.5. Test only."
        ),
        "server_sk_hex": SERVER_SK.hex(),
        "server_pk_hex": p256_pk(SERVER_SK).hex(),
        "other_pk_hex": p256_pk(OTHER_SK).hex(),
        "canonical_json": canonical,
        "vectors": vectors,
        "negative_vectors": negative,
    }


def write(name: str, data: dict) -> None:
    path = OUT / name
    text = json.dumps(data, indent=2, ensure_ascii=False) + "\n"
    path.write_text(text, encoding="utf-8")
    print(f"wrote {path}")


if __name__ == "__main__":
    # RFC 6979 A.2.5: public key and the SHA-256 signature of "sample".
    assert p256_pk(SERVER_SK).hex() == (
        "0460fed4ba255a9d31c961eb74c6356d68c049b8923b61fa6ce669622e60f29fb6"
        "7903fe1008b8bc99a41ae9e95628bc64f2f1b20c2d7e9f5177a3c294d4462299"
    )
    assert p256_sign_raw(SERVER_SK, b"sample") == (
        0xEFD48B2AACB6A8FD1140DD9CD45E81D69D2C877B56AAF991C34D0EA84EAF3716,
        0xF7CB1C942D657C41D436C7A1B6E29F65F3E900DBB9AFF4064DC4AB2F843ACDA8,
    )
    write("sms-v1.json", build_sms())
    write("mqtt-v1.json", build_mqtt())
