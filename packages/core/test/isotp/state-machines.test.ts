import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bytesToHex } from "../../src/bytes/index.js";
import {
  FlowStatus,
  IsoTpReceiver,
  IsoTpSender,
  encodeFlowControl,
  segment,
  type ReceiverEvent,
} from "../../src/isotp/index.js";

const hex = (b: Uint8Array) => bytesToHex(b, { upper: true, separator: " " });
const seq = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7) & 0xff);
const cts = (bs = 0, st = 0) =>
  encodeFlowControl({ status: FlowStatus.ContinueToSend, blockSize: bs, stMin: st });

describe("IsoTpReceiver", () => {
  it("delivers single frames", () => {
    const r = new IsoTpReceiver();
    expect(r.onFrame(Uint8Array.of(0x02, 0x01, 0x0c, 0xaa), 0)).toEqual([
      { type: "message", payload: Uint8Array.of(0x01, 0x0c) },
    ]);
  });

  it("answers a first frame with flow control and reassembles", () => {
    const r = new IsoTpReceiver({ blockSize: 0, stMin: 5, padding: 0xaa });
    const frames = segment(seq(20));
    const ev = r.onFrame(frames[0]!, 0);
    expect(ev.map((e) => (e.type === "send" ? hex(e.frame) : e.type))).toEqual(["30 00 05 AA AA AA AA AA"]);
    expect(r.busy).toBe(true);
    expect(r.onFrame(frames[1]!, 1)).toEqual([]);
    const done = r.onFrame(frames[2]!, 2);
    expect(done).toEqual([{ type: "message", payload: seq(20) }]);
    expect(r.busy).toBe(false);
  });

  it("sends a new FC after each block", () => {
    const r = new IsoTpReceiver({ blockSize: 2 });
    const frames = segment(seq(40)); // FF + 5 CF
    const sent: string[] = [];
    let msg: Uint8Array | undefined;
    frames.forEach((f, i) => {
      for (const e of r.onFrame(f, i)) {
        if (e.type === "send") sent.push(hex(e.frame));
        if (e.type === "message") msg = e.payload;
      }
    });
    // FC after FF, after CF2, after CF4 (not after the final CF5)
    expect(sent).toEqual(["30 02 00", "30 02 00", "30 02 00"]);
    expect(msg).toEqual(seq(40));
  });

  it("rejects wrong sequence numbers", () => {
    const r = new IsoTpReceiver();
    const frames = segment(seq(20));
    r.onFrame(frames[0]!, 0);
    expect(r.onFrame(frames[2]!, 1)).toEqual([{ type: "error", code: "UNEXPECTED_SN" }]);
    expect(r.busy).toBe(false);
  });

  it("times out waiting for a consecutive frame (N_Cr)", () => {
    const r = new IsoTpReceiver({ timings: { nCrMs: 1000 } });
    r.onFrame(segment(seq(20))[0]!, 0);
    expect(r.poll(999)).toEqual([]);
    expect(r.poll(1000)).toEqual([{ type: "error", code: "TIMEOUT_CR" }]);
    expect(r.busy).toBe(false);
  });

  it("replies OVERFLOW for messages above maxLength", () => {
    const r = new IsoTpReceiver({ maxLength: 10 });
    const ev = r.onFrame(segment(seq(20))[0]!, 0);
    expect(ev.map((e) => (e.type === "send" ? hex(e.frame) : e))).toEqual([
      "32 00 00",
      { type: "error", code: "OVERFLOW" },
    ]);
  });

  it("a new first frame restarts reception", () => {
    const r = new IsoTpReceiver();
    r.onFrame(segment(seq(20))[0]!, 0);
    const f2 = segment(seq(9));
    const ev: ReceiverEvent[] = [...r.onFrame(f2[0]!, 1), ...r.onFrame(f2[1]!, 2)];
    expect(ev.filter((e) => e.type === "message")).toEqual([{ type: "message", payload: seq(9) }]);
  });

  it("ignores stray consecutive and flow control frames when idle, rejects garbage", () => {
    const r = new IsoTpReceiver();
    expect(r.onFrame(Uint8Array.of(0x21, 1, 2), 0)).toEqual([]);
    expect(r.onFrame(cts(), 0)).toEqual([]);
    expect(r.onFrame(Uint8Array.of(0x40), 0)).toEqual([{ type: "error", code: "INVALID_FRAME" }]);
  });
});

describe("IsoTpSender", () => {
  it("single frame completes immediately", () => {
    const s = new IsoTpSender(Uint8Array.of(0x01, 0x0c));
    expect(s.start(0).map(hex)).toEqual(["02 01 0C"]);
    expect(s.state).toBe("done");
  });

  it("sends FF, then all CFs on CTS with BS=0", () => {
    const s = new IsoTpSender(seq(20));
    expect(s.start(0).map(hex)).toEqual(["10 14 00 07 0E 15 1C 23"]);
    expect(s.state).toBe("wait-fc");
    const r = s.onFlowControl(cts(0, 10), 5);
    expect(r).toMatchObject({ type: "send", stMinMs: 10 });
    expect(r.type === "send" && r.frames.length).toBe(2);
    expect(s.state).toBe("done");
  });

  it("respects block size", () => {
    const s = new IsoTpSender(seq(40));
    s.start(0);
    const r1 = s.onFlowControl(cts(2), 1);
    expect(r1.type === "send" && r1.frames.map((f) => f[0])).toEqual([0x21, 0x22]);
    expect(s.state).toBe("wait-fc");
    const r2 = s.onFlowControl(cts(2), 2);
    expect(r2.type === "send" && r2.frames.map((f) => f[0])).toEqual([0x23, 0x24]);
    const r3 = s.onFlowControl(cts(2), 3);
    expect(r3.type === "send" && r3.frames.map((f) => f[0])).toEqual([0x25]);
    expect(s.state).toBe("done");
  });

  it("handles WAIT and gives up after N_WFTmax", () => {
    const s = new IsoTpSender(seq(20), { timings: { maxWaitFrames: 2 } });
    s.start(0);
    const wait = encodeFlowControl({ status: FlowStatus.Wait, blockSize: 0, stMin: 0 });
    expect(s.onFlowControl(wait, 1)).toEqual({ type: "wait" });
    expect(s.onFlowControl(wait, 2)).toEqual({ type: "wait" });
    expect(s.onFlowControl(wait, 3)).toEqual({ type: "error", code: "WFT_OVERRUN" });
    expect(s.state).toBe("error");
  });

  it("aborts on OVERFLOW and invalid FC", () => {
    const s = new IsoTpSender(seq(20));
    s.start(0);
    expect(
      s.onFlowControl(encodeFlowControl({ status: FlowStatus.Overflow, blockSize: 0, stMin: 0 }), 1),
    ).toEqual({
      type: "error",
      code: "OVERFLOW",
    });
    const s2 = new IsoTpSender(seq(20));
    s2.start(0);
    expect(s2.onFlowControl(Uint8Array.of(0x35, 0, 0), 1)).toEqual({ type: "error", code: "INVALID_FC" });
  });

  it("times out waiting for flow control (N_Bs)", () => {
    const s = new IsoTpSender(seq(20), { timings: { nBsMs: 1000 } });
    s.start(0);
    expect(s.poll(999)).toBeUndefined();
    expect(s.poll(1000)).toEqual({ type: "error", code: "TIMEOUT_BS" });
    // WAIT restarts the N_Bs timer
    const s2 = new IsoTpSender(seq(20), { timings: { nBsMs: 1000 } });
    s2.start(0);
    s2.onFlowControl(encodeFlowControl({ status: FlowStatus.Wait, blockSize: 0, stMin: 0 }), 900);
    expect(s2.poll(1800)).toBeUndefined();
  });

  it("ignores FC when not waiting and rejects start twice", () => {
    const s = new IsoTpSender(Uint8Array.of(1));
    s.start(0);
    expect(s.onFlowControl(cts(), 0)).toEqual({ type: "ignored" });
    expect(() => s.start(0)).toThrow();
  });
});

describe("property: sender -> receiver round trip", () => {
  it("any payload, block size and STmin reassembles exactly", () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ minLength: 1, maxLength: 600 }),
        fc.integer({ min: 0, max: 8 }),
        fc.integer({ min: 0, max: 0x7f }),
        fc.option(fc.integer({ min: 0, max: 255 }), { nil: undefined }),
        (payload, bs, st, pad) => {
          const sender = new IsoTpSender(payload, pad === undefined ? {} : { padding: pad });
          const receiver = new IsoTpReceiver({ blockSize: bs, stMin: st });
          let t = 0;
          let received: Uint8Array | undefined;
          const deliver = (frame: Uint8Array): void => {
            for (const e of receiver.onFrame(frame, t++)) {
              if (e.type === "message") received = e.payload;
              if (e.type === "error") throw new Error(e.code);
              if (e.type === "send") {
                const r = sender.onFlowControl(e.frame, t++);
                if (r.type === "error") throw new Error(r.code);
                if (r.type === "send") {
                  expect(r.stMinMs).toBe(st);
                  r.frames.forEach(deliver);
                }
              }
            }
          };
          sender.start(t++).forEach(deliver);
          expect(sender.state).toBe("done");
          expect(received).toEqual(payload);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("segment() frames always decode and never exceed 8 bytes", () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 1, maxLength: 4095 }), (payload) => {
        const frames = segment(payload);
        for (const f of frames) expect(f.length).toBeLessThanOrEqual(8);
        const total = frames.reduce(
          (n, f, i) => n + f.length - (i === 0 ? (frames.length === 1 ? 1 : 2) : 1),
          0,
        );
        expect(total).toBe(payload.length);
      }),
      { numRuns: 100 },
    );
  });
});
