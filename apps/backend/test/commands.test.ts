import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { base64urlEncode, bytesToHex, hexToBytes } from "@obda/core";
import { COMMAND_CODES, type CommandEnvelope, canonicalJson, verifyCommand } from "@obda/protocol";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  LocalDevCommandSigner,
  NoCommandSigner,
  createCommandSigner,
  signerKeyId,
} from "../src/adapters/command-signer.js";
import { MemoryCommandAuditStore } from "../src/adapters/memory-commands.js";
import { createServices } from "../src/app.js";
import { parseResultData, userKid } from "../src/commands/schema.js";
import { ConfigError, loadConfig } from "../src/config.js";
import { normalizeClaimCode } from "../src/devices/claim-code.js";
import { createBackground } from "../src/jobs/background.js";
import type { CommandSigner } from "../src/ports/commands.js";
import { deriveServerKeys } from "../src/shared/crypto.js";
import { MqttBridge } from "../src/telemetry/mqtt-bridge.js";
import {
  FakeMqttTransport,
  PHONE_A,
  PHONE_B,
  TEST_SECRET,
  type TestApp,
  createTestApp,
  errorCode,
  login,
  testConfig,
} from "./helpers.js";

const DEVICE = "OBDA0000000001";
const OTHER = "OBDA0000000002";
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const LOCAL_DEV = { COMMAND_SIGNER: "local-dev", COMMAND_SIGNER_KEY_FILE: "/run/obda/dev-command-key.pem" };

function devKeyPem(): string {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return privateKey.export({ type: "pkcs8", format: "pem" }).toString();
}

const KEY_PEM = devKeyPem();

/** The PEM of a raw P-256 key pair (hex), via Node's own JWK import. */
function pemOf(skHex: string, pkHex: string): string {
  const pk = hexToBytes(pkHex);
  const key = createPrivateKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      d: base64urlEncode(hexToBytes(skHex)),
      x: base64urlEncode(pk.slice(1, 33)),
      y: base64urlEncode(pk.slice(33, 65)),
    },
  });
  return key.export({ type: "pkcs8", format: "pem" }).toString();
}

interface Setup {
  app: TestApp;
  signer: LocalDevCommandSigner;
  transport: FakeMqttTransport;
  bridge: MqttBridge;
  auth: { userId: string; sessionId: string };
  authB: { userId: string; sessionId: string };
  carId: string;
}

async function setup(
  options: { signer?: CommandSigner; transport?: FakeMqttTransport | null; consent?: boolean } = {},
): Promise<Setup> {
  const signer = LocalDevCommandSigner.fromPem(KEY_PEM);
  const commandSigner = options.signer ?? signer;
  const transport = options.transport === undefined ? new FakeMqttTransport() : options.transport;
  const app = createTestApp(commandSigner.name === "local-dev" ? LOCAL_DEV : {}, {
    commandSigner,
    mqttTransport: transport,
  });
  const a = await login(app, PHONE_A);
  const b = await login(app, PHONE_B);
  const car = await app.services.vehicles.create(a.userId, { name: "Car" });
  for (const [id, code] of [
    [DEVICE, "7K3M-9QX2-H4TB"],
    [OTHER, "8K3M-9QX2-H4TC"],
  ] as const) {
    await app.services.devices.register({
      deviceId: id,
      hardwareRev: "revA",
      firmwareVersion: "0.1.0",
      claimCode: normalizeClaimCode(code),
    });
  }
  const auth = await app.api.authenticate(`Bearer ${a.tokens.accessToken}`);
  const authB = await app.api.authenticate(`Bearer ${b.tokens.accessToken}`);
  await app.api.claimDevice(auth, {
    deviceId: DEVICE,
    claimCode: "7K3M9QX2H4TB",
    vehicleId: car.id,
    locationConsent: options.consent ?? true,
  });
  const bridge = new MqttBridge({
    transport: transport ?? new FakeMqttTransport(),
    ingest: app.services.telemetry,
    commands: app.services.commands,
    clock: app.clock,
    logger: app.logger,
  });
  return { app, signer, transport: transport ?? new FakeMqttTransport(), bridge, auth, authB, carId: car.id };
}

let keyN = 0;
const key = () => `idem-key-${String(++keyN).padStart(8, "0")}`;

const body = (command: string, over: Record<string, unknown> = {}) => ({
  command,
  idempotencyKey: key(),
  ...over,
});

const lastEnvelope = (t: FakeMqttTransport): CommandEnvelope => {
  const m = t.published.at(-1);
  if (m === undefined) throw new Error("nothing published");
  return JSON.parse(m.payload) as CommandEnvelope;
};

const reply = (bridge: MqttBridge, deviceId: string, kind: "ack" | "result", payload: unknown) =>
  bridge.handle({
    topic: `v1/dev/${deviceId}/${kind}`,
    payload: new TextEncoder().encode(typeof payload === "string" ? payload : JSON.stringify(payload)),
  });

const ackOf = (env: CommandEnvelope) => ({
  cmd: env.payload.cmd,
  cmd_id: env.payload.cmd_id,
  ctr: env.payload.ctr,
  status: "RECEIVED",
  ts: 0,
  v: 1,
});

const resultOf = (env: CommandEnvelope, over: Record<string, unknown> = {}) => ({
  cmd: env.payload.cmd,
  cmd_id: env.payload.cmd_id,
  ctr: env.payload.ctr,
  status: "OK",
  v: 1,
  ...over,
});

describe("command signer", () => {
  it("none: no key, every command answers 503 signer_not_configured", async () => {
    const signer = new NoCommandSigner();
    expect(signer.keyId).toBeNull();
    expect(signer.productionReady).toBe(true);
    const s = await setup({ signer });
    expect(await errorCode(s.app.step.createCommand(s.auth, DEVICE, body("STATUS")))).toBe(
      "503 signer_not_configured",
    );
    expect(s.transport.published).toEqual([]);
  });

  it("local-dev reproduces the golden ECDSA P-256 vectors (RFC 6979, low-S)", async () => {
    const path = fileURLToPath(new URL("../../../docs/specs/test-vectors/mqtt-v1.json", import.meta.url));
    const v = JSON.parse(await readFile(path, "utf8")) as {
      server_sk_hex: string;
      server_pk_hex: string;
      vectors: { payload: CommandEnvelope["payload"]; sig: string }[];
    };
    const signer = LocalDevCommandSigner.fromPem(pemOf(v.server_sk_hex, v.server_pk_hex));
    expect(bytesToHex(signer.publicKey)).toBe(v.server_pk_hex);
    expect(signer.keyId).toBe(signerKeyId(hexToBytes(v.server_pk_hex)));
    expect(signer.keyId).toMatch(/^[0-9a-f]{16}$/);
    for (const vector of v.vectors) {
      expect((await signer.sign(vector.payload)).sig).toBe(vector.sig);
    }
  });

  it("refuses a file that is not an unencrypted P-256 private key, without echoing it", async () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
      type: "pkcs8",
      format: "pem",
    });
    const p384 = generateKeyPairSync("ec", { namedCurve: "secp384r1" }).privateKey.export({
      type: "pkcs8",
      format: "pem",
    });
    for (const pem of [rsa.toString(), p384.toString(), "not a key", KEY_PEM.replace(/\n[^\n]{20}/, "\n")]) {
      let message = "";
      try {
        LocalDevCommandSigner.fromPem(pem);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toMatch(/^COMMAND_SIGNER_KEY_FILE: /);
      expect(message).not.toContain("PRIVATE KEY");
    }
    await expect(createCommandSigner("local-dev", null)).rejects.toThrow(/COMMAND_SIGNER_KEY_FILE/);
    expect((await createCommandSigner("none", null)).name).toBe("none");
  });

  it("production refuses local-dev in the configuration and in the composition root", () => {
    let problems: string[] = [];
    try {
      loadConfig({ NODE_ENV: "production", SERVER_SECRET: TEST_SECRET, ...LOCAL_DEV });
    } catch (err) {
      if (err instanceof ConfigError) problems = err.problems;
    }
    expect(problems.some((p) => p.startsWith("COMMAND_SIGNER: local-dev"))).toBe(true);
    expect(() => testConfig({ COMMAND_SIGNER: "local-dev" })).toThrow(/COMMAND_SIGNER_KEY_FILE/);
    expect(() => testConfig({ COMMAND_SIGNER_KEY_FILE: "/x.pem" })).toThrow(/COMMAND_SIGNER_KEY_FILE/);
    expect(() => testConfig({ COMMAND_SIGNER: "aws-kms" })).toThrow(/COMMAND_SIGNER/);

    const signer = LocalDevCommandSigner.fromPem(KEY_PEM);
    const prod = { ...testConfig(LOCAL_DEV), env: "production" as const };
    const sms = { name: "real", productionReady: true, sendOtp: async () => undefined };
    const issuer = {
      name: "ca",
      productionReady: true,
      issue: async () => {
        throw new Error("unused");
      },
      revoke: async () => undefined,
    };
    expect(() => createServices(prod, { sms, certificateIssuer: issuer, commandSigner: signer })).toThrow(
      /command signer "local-dev" is not production-ready/,
    );
    // Never another signer than the configured one.
    expect(() => createServices(testConfig(), { commandSigner: signer })).toThrow(/COMMAND_SIGNER=none/);
    expect(() => createServices(testConfig(LOCAL_DEV))).toThrow(/COMMAND_SIGNER=local-dev/);
  });
});

describe("creating a command", () => {
  it("signs a fresh payload that @obda/protocol verifies, publishes it to the device topic with QoS 1", async () => {
    const s = await setup();
    const t0 = s.app.clock.now();
    const view = await s.app.step.createCommand(s.auth, DEVICE, body("LOCK"));
    expect(view).toEqual({
      commandId: view.commandId,
      command: "LOCK",
      status: "sent",
      channel: "mqtt",
      createdAt: new Date(t0).toISOString(),
      updatedAt: new Date(t0).toISOString(),
      expiresAt: new Date(t0 + 30 * SECOND).toISOString(),
    });
    expect(s.transport.published).toHaveLength(1);
    expect(s.transport.published[0]?.topic).toBe(`v1/dev/${DEVICE}/cmd`);
    expect(s.transport.published[0]?.qos).toBe(1);

    const env = lastEnvelope(s.transport);
    expect(Object.keys(env).sort()).toEqual(["payload", "sig"]);
    const nowS = Math.floor(t0 / 1000);
    expect(env.payload).toEqual({
      cmd: "LOCK",
      cmd_id: view.commandId,
      ctr: nowS,
      device_id: DEVICE,
      expires_at: nowS + 30,
      issued_at: nowS,
      kid: env.payload.kid,
      params: {},
      v: 1,
    });
    expect(env.payload.kid).toMatch(/^[0-9a-v]{8}$/);
    const check = verifyCommand(s.transport.published[0]?.payload, {
      publicKey: s.signer.publicKey,
      deviceId: DEVICE,
      lastCtr: 0,
      clockTrusted: true,
      now: nowS,
    });
    expect(check.ok).toBe(true);
    // Another device or a used counter is refused by the device's own check.
    expect(
      verifyCommand(env, {
        publicKey: s.signer.publicKey,
        deviceId: OTHER,
        lastCtr: 0,
        clockTrusted: false,
        now: 0,
      }),
    ).toEqual({ ok: false, reason: "WRONG_DEVICE" });
    expect(
      verifyCommand(env, {
        publicKey: s.signer.publicKey,
        deviceId: DEVICE,
        lastCtr: nowS,
        clockTrusted: false,
        now: 0,
      }),
    ).toEqual({ ok: false, reason: "REPLAY" });
  });

  it("gives every command a new cmd_id and a strictly increasing counter", async () => {
    const s = await setup();
    const ids = new Set<string>();
    let last = 0;
    for (const cmd of ["STATUS", "LOCK", "LOCATE", "MIRROR_FOLD"]) {
      s.app.clock.advance(3 * SECOND);
      await s.app.step.createCommand(s.auth, DEVICE, body(cmd));
      const env = lastEnvelope(s.transport);
      ids.add(env.payload.cmd_id);
      expect(env.payload.ctr).toBeGreaterThan(last);
      last = env.payload.ctr;
    }
    expect(ids.size).toBe(4);
  });

  it("the kid is stable per owner and key epoch, and changes on transfer", async () => {
    const keys = deriveServerKeys(new TextEncoder().encode(TEST_SECRET));
    const kid = userKid(keys, DEVICE, "u1", 1);
    expect(kid).toMatch(/^[0-9a-v]{8}$/);
    expect(userKid(keys, DEVICE, "u1", 1)).toBe(kid);
    expect(userKid(keys, DEVICE, "u1", 2)).not.toBe(kid);
    expect(userKid(keys, DEVICE, "u2", 1)).not.toBe(kid);
    expect(userKid(keys, OTHER, "u1", 1)).not.toBe(kid);
  });

  it("validates the command and its parameters against the whitelist", async () => {
    const s = await setup();
    const bad = async (b: unknown) => errorCode(s.app.step.createCommand(s.auth, DEVICE, b));
    expect(await bad(body("RAW_CAN"))).toBe("400 invalid_command");
    expect(await bad(body("status"))).toBe("400 invalid_command");
    expect(await bad(body("LOCK", { params: { x: 1 } }))).toBe("400 invalid_command");
    expect(await bad(body("ENGINE_START", { confirm: true }))).toBe("400 invalid_command");
    expect(await bad(body("ENGINE_START", { confirm: true, params: { garage_ack: false } }))).toBe(
      "400 invalid_command",
    );
    expect(
      await bad(body("ENGINE_START", { confirm: true, params: { garage_ack: true, duration_min: 5 } })),
    ).toBe("400 invalid_command");
    expect(await bad({ command: "LOCK", idempotencyKey: "short" })).toBe("400 invalid_request");
    expect(await bad({ command: "LOCK" })).toBe("400 invalid_request");
    expect(await bad({ ...body("LOCK"), extra: 1 })).toBe("400 invalid_request");
    expect(await bad(body("LOCK", { confirm: false }))).toBe("400 invalid_request");
    expect(s.transport.published).toEqual([]);

    await s.app.step.createCommand(
      s.auth,
      DEVICE,
      body("ENGINE_START", { confirm: true, params: { garage_ack: true } }),
    );
    expect(lastEnvelope(s.transport).payload.params).toEqual({ garage_ack: true });
  });

  it("requires confirm for UNLOCK, ENGINE_START and ENGINE_STOP", async () => {
    const s = await setup();
    for (const [cmd, params] of [
      ["UNLOCK", undefined],
      ["ENGINE_START", { garage_ack: true }],
      ["ENGINE_STOP", undefined],
    ] as const) {
      const b = params === undefined ? body(cmd) : body(cmd, { params });
      expect(await errorCode(s.app.step.createCommand(s.auth, DEVICE, b))).toBe("400 confirm_required");
    }
    expect(s.transport.published).toEqual([]);
    expect((await s.app.step.createCommand(s.auth, DEVICE, body("UNLOCK", { confirm: true }))).status).toBe(
      "sent",
    );
    // Low-risk commands take confirm too (the app may always send it).
    s.app.clock.advance(3 * SECOND);
    expect((await s.app.step.createCommand(s.auth, DEVICE, body("LOCK", { confirm: true }))).status).toBe(
      "sent",
    );
  });

  it("answers 404 for a device the caller does not own, and 409 for an inactive one", async () => {
    const s = await setup();
    expect(await errorCode(s.app.step.createCommand(s.authB, DEVICE, body("STATUS")))).toBe("404 not_found");
    expect(await errorCode(s.app.step.createCommand(s.auth, OTHER, body("STATUS")))).toBe("404 not_found");
    expect(await errorCode(s.app.step.createCommand(s.auth, "OBDA9999999999", body("STATUS")))).toBe(
      "404 not_found",
    );
    expect(await errorCode(s.app.step.createCommand(s.auth, "bad id!", body("STATUS")))).toBe(
      "400 invalid_id",
    );
    await s.app.services.devices.setStatus(DEVICE, "suspended");
    expect(await errorCode(s.app.step.createCommand(s.auth, DEVICE, body("STATUS")))).toBe(
      "409 device_inactive",
    );
    expect(s.transport.published).toEqual([]);
  });

  it("answers 503 transport_not_configured without a broker connection", async () => {
    const s = await setup({ transport: null });
    expect(await errorCode(s.app.step.createCommand(s.auth, DEVICE, body("STATUS")))).toBe(
      "503 transport_not_configured",
    );
    expect(s.app.repos.commands.dump()).toEqual([]);
  });

  it("answers 503 signer_unavailable when the signer fails, storing and sending nothing", async () => {
    const failing: CommandSigner = {
      name: "local-dev",
      productionReady: false,
      keyId: "0123456789abcdef",
      sign: async () => {
        throw new Error("kms timeout");
      },
    };
    const s = await setup({ signer: failing });
    expect(await errorCode(s.app.step.createCommand(s.auth, DEVICE, body("STATUS")))).toBe(
      "503 signer_unavailable",
    );
    expect(s.transport.published).toEqual([]);
    expect(s.app.repos.commands.dump()).toEqual([]);
  });

  it("marks a command failed (PUBLISH_FAILED) when the broker does not take it", async () => {
    const s = await setup();
    s.transport.failPublish = new Error("not connected");
    const view = await s.app.step.createCommand(s.auth, DEVICE, body("LOCK"));
    expect(view.status).toBe("failed");
    expect(view.reason).toBe("PUBLISH_FAILED");
    const events = s.app.repos.commandAudit.dump().map((e) => e.event);
    expect(events).toEqual(["created", "publish_failed"]);
  });
});

describe("idempotency", () => {
  it("a retried request returns the same command and sends nothing new", async () => {
    const s = await setup();
    const b = body("LOCK");
    const first = await s.app.step.createCommand(s.auth, DEVICE, b);
    s.app.clock.advance(10 * SECOND); // also past the 2 s body gap: a retry is not rate limited
    const again = await s.app.step.createCommand(s.auth, DEVICE, b);
    expect(again).toEqual(first);
    expect(s.transport.published).toHaveLength(1);
    expect(s.app.repos.commands.dump()).toHaveLength(1);
  });

  it("the same key with another command is a conflict; another user's key is their own", async () => {
    const s = await setup();
    const b = body("LOCK");
    await s.app.step.createCommand(s.auth, DEVICE, b);
    expect(
      await errorCode(s.app.step.createCommand(s.auth, DEVICE, { ...b, command: "UNLOCK", confirm: true })),
    ).toBe("409 idempotency_conflict");
    // B does not own the device: the key does not leak A's command.
    expect(await errorCode(s.app.step.createCommand(s.authB, DEVICE, b))).toBe("404 not_found");
  });

  it("a retry is answered even while rate limited", async () => {
    const s = await setup();
    const b = body("STATUS");
    const first = await s.app.step.createCommand(s.auth, DEVICE, b);
    expect(await errorCode(s.app.step.createCommand(s.auth, DEVICE, body("STATUS")))).toBe(
      "429 rate_limited",
    );
    expect(await s.app.step.createCommand(s.auth, DEVICE, b)).toEqual(first);
  });
});

describe("rate limits", () => {
  const retryAfter = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (err) {
      return (err as { status: number; retryAfterSeconds?: number }).retryAfterSeconds;
    }
    throw new Error("expected 429");
  };

  it("keep the firmware's gap per class and answer 429 with Retry-After", async () => {
    const s = await setup();
    await s.app.step.createCommand(s.auth, DEVICE, body("LOCK"));
    expect(await retryAfter(s.app.step.createCommand(s.auth, DEVICE, body("MIRROR_FOLD")))).toBe(2);
    // Another class is not held up by the body gap.
    expect((await s.app.step.createCommand(s.auth, DEVICE, body("STATUS"))).status).toBe("sent");
    s.app.clock.advance(2 * SECOND);
    expect((await s.app.step.createCommand(s.auth, DEVICE, body("MIRROR_FOLD"))).status).toBe("sent");
  });

  it("at most 6 commands per device per minute (SECURITY.md §3)", async () => {
    const s = await setup();
    for (let i = 0; i < 6; i++) {
      await s.app.step.createCommand(s.auth, DEVICE, body(i % 2 ? "STATUS" : "LOCATE"));
      s.app.clock.advance(1100);
    }
    expect(await errorCode(s.app.step.createCommand(s.auth, DEVICE, body("LOCK")))).toBe("429 rate_limited");
    s.app.clock.advance(MINUTE);
    expect((await s.app.step.createCommand(s.auth, DEVICE, body("LOCK"))).status).toBe("sent");
  });

  it("ENGINE_START: 60 s gap, two in 30 minutes", async () => {
    const s = await setup();
    const start = () => body("ENGINE_START", { confirm: true, params: { garage_ack: true } });
    await s.app.step.createCommand(s.auth, DEVICE, start());
    expect(await retryAfter(s.app.step.createCommand(s.auth, DEVICE, start()))).toBe(60);
    s.app.clock.advance(MINUTE);
    await s.app.step.createCommand(s.auth, DEVICE, start());
    s.app.clock.advance(MINUTE);
    expect(await errorCode(s.app.step.createCommand(s.auth, DEVICE, start()))).toBe("429 rate_limited");
    // Stopping is never held up by the start limits.
    expect(
      (await s.app.step.createCommand(s.auth, DEVICE, body("ENGINE_STOP", { confirm: true }))).status,
    ).toBe("sent");
  });

  it("refusals are audited, without a command being stored or signed", async () => {
    const s = await setup();
    await s.app.step.createCommand(s.auth, DEVICE, body("STATUS"));
    await errorCode(s.app.step.createCommand(s.auth, DEVICE, body("STATUS")));
    await errorCode(s.app.step.createCommand(s.auth, DEVICE, body("UNLOCK")));
    const denied = s.app.repos.commandAudit.dump().filter((e) => e.event === "denied");
    expect(denied.map((e) => [e.command, e.reason, e.commandId, e.ctr])).toEqual([
      ["STATUS", "rate_limited", null, null],
      ["UNLOCK", "confirm_required", null, null],
    ]);
    expect(s.app.repos.commands.dump()).toHaveLength(1);
  });
});

describe("device replies", () => {
  it("ack then result move the command to succeeded, with STATUS data", async () => {
    const s = await setup();
    const view = await s.app.step.createCommand(s.auth, DEVICE, body("STATUS"));
    const env = lastEnvelope(s.transport);
    s.app.clock.advance(800);
    expect(await reply(s.bridge, DEVICE, "ack", ackOf(env))).toBe("cmd_acked");
    expect((await s.app.api.getCommand(s.auth, DEVICE, view.commandId)).status).toBe("acked");
    s.app.clock.advance(1200);
    const data = { engine: false, ignition: false, locked: true, vbat_mv: 12_600, x9: 1 };
    expect(await reply(s.bridge, DEVICE, "result", resultOf(env, { data, ts: 1_727_600_006 }))).toBe(
      "cmd_completed",
    );
    const done = await s.app.api.getCommand(s.auth, DEVICE, view.commandId);
    expect(done).toMatchObject({ status: "succeeded", updatedAt: new Date(s.app.clock.now()).toISOString() });
    expect(done.result).toEqual({ batteryMv: 12_600, locked: true, engineRunning: false, ignition: false });
    expect(done.reason).toBeUndefined();
    // QoS 1 redelivery and the device's cached resend change nothing.
    expect(await reply(s.bridge, DEVICE, "ack", ackOf(env))).toBe("cmd_duplicate");
    expect(await reply(s.bridge, DEVICE, "result", resultOf(env, { replay: true }))).toBe("cmd_duplicate");
    expect((await s.app.api.getCommand(s.auth, DEVICE, view.commandId)).result).toEqual(done.result);
  });

  it("an interlock refusal is rejected with the device's reason; ERROR is failed", async () => {
    const s = await setup();
    const a = await s.app.step.createCommand(s.auth, DEVICE, body("LOCK"));
    const envA = lastEnvelope(s.transport);
    await reply(s.bridge, DEVICE, "result", resultOf(envA, { status: "PRECOND", reason: "SPEED_NOT_ZERO" }));
    expect(await s.app.api.getCommand(s.auth, DEVICE, a.commandId)).toMatchObject({
      status: "rejected",
      reason: "SPEED_NOT_ZERO",
    });
    s.app.clock.advance(3 * SECOND);
    const b = await s.app.step.createCommand(s.auth, DEVICE, body("MIRROR_FOLD"));
    await reply(s.bridge, DEVICE, "result", resultOf(lastEnvelope(s.transport), { status: "ERROR" }));
    expect(await s.app.api.getCommand(s.auth, DEVICE, b.commandId)).toMatchObject({
      status: "failed",
      reason: "ERROR",
    });
  });

  it("LOCATE keeps the position only with location consent", async () => {
    const withConsent = await setup();
    const a = await withConsent.app.step.createCommand(withConsent.auth, DEVICE, body("LOCATE"));
    await reply(
      withConsent.bridge,
      DEVICE,
      "result",
      resultOf(lastEnvelope(withConsent.transport), { data: { lat_e7: 479_184_000, lon_e7: 1_069_177_000 } }),
    );
    expect((await withConsent.app.api.getCommand(withConsent.auth, DEVICE, a.commandId)).result).toEqual({
      latE7: 479_184_000,
      lonE7: 1_069_177_000,
    });
    expect(withConsent.app.repos.commandAudit.dump().at(-1)?.hasLocation).toBe(true);
    // Withdrawing consent erases it from stored commands too.
    await withConsent.app.api.updateDevice(withConsent.auth, DEVICE, { locationConsent: false });
    expect(
      (await withConsent.app.api.getCommand(withConsent.auth, DEVICE, a.commandId)).result,
    ).toBeUndefined();
    expect(JSON.stringify(withConsent.app.repos.commands.dump())).not.toContain("479184000");

    const without = await setup({ consent: false });
    const b = await without.app.step.createCommand(without.auth, DEVICE, body("LOCATE"));
    await reply(
      without.bridge,
      DEVICE,
      "result",
      resultOf(lastEnvelope(without.transport), { data: { lat_e7: 479_184_000, lon_e7: 1_069_177_000 } }),
    );
    const view = await without.app.api.getCommand(without.auth, DEVICE, b.commandId);
    expect(view.status).toBe("succeeded");
    expect(view.result).toBeUndefined();
    expect(JSON.stringify(without.app.repos.commands.dump())).not.toContain("479184000");
  });

  it("a device only reaches its own commands, and only with the signed counter and command", async () => {
    const s = await setup();
    const view = await s.app.step.createCommand(s.auth, DEVICE, body("LOCK"));
    const env = lastEnvelope(s.transport);
    expect(await reply(s.bridge, OTHER, "ack", ackOf(env))).toBe("cmd_unknown_command");
    expect(await reply(s.bridge, OTHER, "result", resultOf(env))).toBe("cmd_unknown_command");
    expect(await reply(s.bridge, DEVICE, "ack", { ...ackOf(env), ctr: env.payload.ctr + 1 })).toBe(
      "cmd_mismatch",
    );
    expect(await reply(s.bridge, DEVICE, "ack", { ...ackOf(env), cmd: "UNLOCK" })).toBe("cmd_mismatch");
    expect(await reply(s.bridge, DEVICE, "result", resultOf(env, { cmd: "UNLOCK" }))).toBe("cmd_mismatch");
    expect(await reply(s.bridge, DEVICE, "result", resultOf(env, { ctr: 1 }))).toBe("cmd_mismatch");
    expect(await reply(s.bridge, DEVICE, "ack", "{not json")).toBe("cmd_malformed");
    expect(await reply(s.bridge, DEVICE, "ack", { ...ackOf(env), device_id: DEVICE })).toBe("cmd_schema");
    // The firmware's shape only: every key of the ack, data an object of 1-8 int/bool values, a bounded ts.
    const { cmd: _cmd, ...ackWithoutCmd } = ackOf(env);
    expect(await reply(s.bridge, DEVICE, "ack", ackWithoutCmd)).toBe("cmd_schema");
    expect(await reply(s.bridge, DEVICE, "ack", { ...ackOf(env), status: "OK" })).toBe("cmd_schema");
    expect(await reply(s.bridge, DEVICE, "ack", { ...ackOf(env), ts: -1 })).toBe("cmd_schema");
    expect(await reply(s.bridge, DEVICE, "ack", { ...ackOf(env), ts: 2 ** 32 })).toBe("cmd_schema");
    expect(await reply(s.bridge, DEVICE, "result", resultOf(env, { ts: 1.5 }))).toBe("cmd_schema");
    expect(await reply(s.bridge, DEVICE, "result", resultOf(env, { data: "v12.6,L1,E0" }))).toBe(
      "cmd_schema",
    );
    expect(await reply(s.bridge, DEVICE, "result", resultOf(env, { data: {} }))).toBe("cmd_schema");
    expect(await reply(s.bridge, DEVICE, "result", resultOf(env, { data: { "Bad-Key": 1 } }))).toBe(
      "cmd_schema",
    );
    expect(await reply(s.bridge, DEVICE, "result", resultOf(env, { data: { ["k".repeat(33)]: 1 } }))).toBe(
      "cmd_schema",
    );
    expect(await reply(s.bridge, DEVICE, "result", resultOf(env, { data: { a: 1.5 } }))).toBe("cmd_schema");
    expect(await reply(s.bridge, DEVICE, "result", resultOf(env, { data: { a: "x" } }))).toBe("cmd_schema");
    expect(await reply(s.bridge, DEVICE, "result", resultOf(env, { data: { a: { b: 1 } } }))).toBe(
      "cmd_schema",
    );
    expect(await reply(s.bridge, DEVICE, "result", resultOf(env, { data: { a: 2 ** 53 } }))).toBe(
      "cmd_schema",
    );
    const nine = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, i]));
    expect(await reply(s.bridge, DEVICE, "result", resultOf(env, { data: nine }))).toBe("cmd_schema");
    expect(await reply(s.bridge, DEVICE, "result", resultOf(env, { reason: "lower" }))).toBe("cmd_schema");
    expect(await reply(s.bridge, DEVICE, "ack", "x".repeat(4096))).toBe("cmd_too_large");
    expect((await s.app.api.getCommand(s.auth, DEVICE, view.commandId)).status).toBe("sent");
  });

  it("replies are rate limited per device", async () => {
    const s = await setup();
    await s.app.step.createCommand(s.auth, DEVICE, body("LOCK"));
    const env = lastEnvelope(s.transport);
    const outcomes: string[] = [];
    for (let i = 0; i < 61; i++) outcomes.push(await reply(s.bridge, DEVICE, "ack", ackOf(env)));
    expect(outcomes.at(-1)).toBe("cmd_rate_limited");
  });

  it("the bridge subscribes to ack and result only when it has the command service", async () => {
    const s = await setup();
    await s.bridge.start();
    expect(s.transport.subscriptions.map((x) => x.filter)).toEqual([
      "$share/obda/v1/dev/+/telemetry",
      "$share/obda/v1/dev/+/event",
      "$share/obda/v1/dev/+/ack",
      "$share/obda/v1/dev/+/result",
    ]);
    await s.bridge.stop();
    const bg = createBackground(s.app.services);
    expect(bg.bridge?.subscriptions().map((x) => x.qos)).toEqual([0, 1, 1, 1]);
  });
});

describe("expiry", () => {
  it("a command without ack expires (NO_ACK); an acked one without result later (NO_RESULT)", async () => {
    const s = await setup();
    const a = await s.app.step.createCommand(s.auth, DEVICE, body("LOCK"));
    s.app.clock.advance(SECOND);
    const b = await s.app.step.createCommand(s.auth, DEVICE, body("STATUS"));
    await reply(s.bridge, DEVICE, "ack", ackOf(lastEnvelope(s.transport)));

    s.app.clock.advance(29 * SECOND);
    expect(await s.app.services.commands.expireStale()).toBe(0);
    s.app.clock.advance(SECOND + 1);
    expect(await s.app.services.commands.expireStale()).toBe(1);
    expect(await s.app.api.getCommand(s.auth, DEVICE, a.commandId)).toMatchObject({
      status: "expired",
      reason: "NO_ACK",
    });
    expect((await s.app.api.getCommand(s.auth, DEVICE, b.commandId)).status).toBe("acked");

    s.app.clock.advance(2 * MINUTE);
    expect(await s.app.services.commands.expireStale()).toBe(1);
    expect(await s.app.api.getCommand(s.auth, DEVICE, b.commandId)).toMatchObject({
      status: "expired",
      reason: "NO_RESULT",
    });
    expect(await s.app.services.commands.expireStale()).toBe(0);
  });

  it("a late ack is not taken, but a late result is: the device did it", async () => {
    const s = await setup();
    const a = await s.app.step.createCommand(s.auth, DEVICE, body("LOCK"));
    const env = lastEnvelope(s.transport);
    s.app.clock.advance(MINUTE);
    await s.app.services.commands.expireStale();
    expect(await reply(s.bridge, DEVICE, "ack", ackOf(env))).toBe("cmd_late_ack");
    expect(await reply(s.bridge, DEVICE, "result", resultOf(env))).toBe("cmd_completed");
    expect((await s.app.api.getCommand(s.auth, DEVICE, a.commandId)).status).toBe("succeeded");
  });

  it("runs as a scheduled job", async () => {
    const s = await setup();
    await s.app.step.createCommand(s.auth, DEVICE, body("LOCK"));
    s.app.clock.advance(MINUTE);
    const bg = createBackground(s.app.services, { transport: null });
    const job = bg.jobs.find((j) => j.name === "command-expiry");
    expect(job?.intervalMs).toBe(15 * SECOND);
    await job?.run();
    expect(s.app.repos.commands.dump()[0]?.status).toBe("expired");
  });
});

describe("reading commands", () => {
  it("lists the caller's commands newest first, with a cursor", async () => {
    const s = await setup();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push((await s.app.step.createCommand(s.auth, DEVICE, body("STATUS"))).commandId);
      s.app.clock.advance(11 * SECOND);
    }
    const first = await s.app.api.listCommands(s.auth, DEVICE, { limit: "2" });
    expect(first.items.map((c) => c.commandId)).toEqual([ids[4], ids[3]]);
    expect(first.nextCursor).not.toBeNull();
    const second = await s.app.api.listCommands(s.auth, DEVICE, { limit: "2", cursor: first.nextCursor });
    expect(second.items.map((c) => c.commandId)).toEqual([ids[2], ids[1]]);
    const third = await s.app.api.listCommands(s.auth, DEVICE, { limit: "2", cursor: second.nextCursor });
    expect(third.items.map((c) => c.commandId)).toEqual([ids[0]]);
    expect(third.nextCursor).toBeNull();
    expect((await s.app.api.listCommands(s.auth, DEVICE, {})).items).toHaveLength(5);
    expect(await errorCode(s.app.api.listCommands(s.auth, DEVICE, { limit: "51" }))).toBe(
      "400 invalid_request",
    );
    expect(await errorCode(s.app.api.listCommands(s.auth, DEVICE, { cursor: "x" }))).toBe(
      "400 invalid_request",
    );
    expect(await errorCode(s.app.api.listCommands(s.authB, DEVICE, {}))).toBe("404 not_found");
  });

  it("another user, another device or an unknown id is 404", async () => {
    const s = await setup();
    const view = await s.app.step.createCommand(s.auth, DEVICE, body("STATUS"));
    expect(await s.app.api.getCommand(s.auth, DEVICE, view.commandId)).toEqual(view);
    expect(await errorCode(s.app.api.getCommand(s.authB, DEVICE, view.commandId))).toBe("404 not_found");
    expect(await errorCode(s.app.api.getCommand(s.auth, OTHER, view.commandId))).toBe("404 not_found");
    expect(
      await errorCode(s.app.api.getCommand(s.auth, DEVICE, "00000000-0000-4000-8000-000000000999")),
    ).toBe("404 not_found");
    expect(await errorCode(s.app.api.getCommand(s.auth, DEVICE, "nope"))).toBe("400 invalid_id");
  });

  it("unbinding deletes the commands of that ownership; the next owner sees none and gets a new kid", async () => {
    const s = await setup();
    const view = await s.app.step.createCommand(s.auth, DEVICE, body("STATUS"));
    const kidBefore = lastEnvelope(s.transport).payload.kid;
    await s.app.step.unbindDevice(s.auth, DEVICE);
    expect(s.app.repos.commands.dump()).toEqual([]);
    const car = await s.app.services.vehicles.create(s.authB.userId, { name: "B car" });
    await s.app.api.claimDevice(s.authB, {
      deviceId: DEVICE,
      claimCode: "7K3M9QX2H4TB",
      vehicleId: car.id,
      locationConsent: false,
    });
    expect(await errorCode(s.app.api.getCommand(s.authB, DEVICE, view.commandId))).toBe("404 not_found");
    expect((await s.app.api.listCommands(s.authB, DEVICE, {})).items).toEqual([]);
    s.app.clock.advance(2 * SECOND); // the device's 1 s gap for reads holds across owners
    await s.app.step.createCommand(s.authB, DEVICE, body("STATUS"));
    const env = lastEnvelope(s.transport);
    expect(env.payload.kid).not.toBe(kidBefore);
    // The server counter keeps rising across owners: the device remembers every counter it has seen.
    expect(env.payload.ctr).toBeGreaterThan(0);
  });

  it("retention deletes old command records but keeps the audit log", async () => {
    const s = await setup();
    await s.app.step.createCommand(s.auth, DEVICE, body("STATUS"));
    const audited = s.app.repos.commandAudit.dump().length;
    s.app.clock.advance(91 * 24 * 60 * MINUTE);
    expect(await s.app.services.commands.purgeExpired()).toBe(1);
    expect(s.app.repos.commands.dump()).toEqual([]);
    expect(s.app.repos.commandAudit.dump()).toHaveLength(audited);
  });
});

describe("audit log", () => {
  it("records who, what, when and the outcome of every step", async () => {
    const s = await setup();
    const view = await s.app.step.createCommand(s.auth, DEVICE, body("STATUS"));
    const env = lastEnvelope(s.transport);
    await reply(s.bridge, DEVICE, "ack", ackOf(env));
    await reply(
      s.bridge,
      DEVICE,
      "result",
      resultOf(env, { data: { vbat_mv: 12_400, locked: false, engine: false } }),
    );
    const entries = await s.app.repos.commandAudit.listForDevice(DEVICE, 10);
    expect(entries.map((e) => e.event)).toEqual(["completed", "acked", "sent", "created"]);
    expect(entries.at(-1)).toMatchObject({
      userId: s.auth.userId,
      sessionId: s.auth.sessionId,
      deviceId: DEVICE,
      commandId: view.commandId,
      command: "STATUS",
      status: "queued",
      ctr: env.payload.ctr,
      kid: env.payload.kid,
      signerKeyId: s.signer.keyId,
      hasLocation: false,
    });
    expect(entries[0]).toMatchObject({ status: "succeeded", sessionId: null });
  });

  it("never holds a VIN, key, signature, payload, phone number or location", async () => {
    const s = await setup();
    const vin = "1M8GDM9AXKP042788";
    await s.app.services.vehicles.create(s.auth.userId, { name: "Second car", vin });
    await s.app.step.createCommand(s.auth, DEVICE, body("LOCATE"));
    const env = lastEnvelope(s.transport);
    await reply(s.bridge, DEVICE, "ack", ackOf(env));
    await reply(
      s.bridge,
      DEVICE,
      "result",
      resultOf(env, { data: { lat_e7: 479_184_000, lon_e7: 1_069_177_000 } }),
    );
    s.app.clock.advance(SECOND);
    await errorCode(s.app.step.createCommand(s.auth, DEVICE, body("UNLOCK")));
    const audit = JSON.stringify(s.app.repos.commandAudit.dump());
    const logs = s.app.logger.text();
    for (const text of [audit, logs]) {
      expect(text).not.toContain(env.sig);
      expect(text).not.toContain("47.9184");
      expect(text).not.toContain("479184000");
      expect(text).not.toContain(vin);
      expect(text).not.toContain(PHONE_A);
      expect(text).not.toContain("PRIVATE KEY");
      expect(text).not.toContain(KEY_PEM.split("\n")[1] as string);
      expect(text).not.toContain(bytesToHex(s.signer.publicKey));
    }
    expect(audit).not.toContain('"payload"');
    expect(s.app.repos.commandAudit.dump().find((e) => e.event === "completed")?.hasLocation).toBe(true);
  });

  it("is append-only: the store has no way to change or remove an entry", () => {
    const methods = Object.getOwnPropertyNames(MemoryCommandAuditStore.prototype).sort();
    expect(methods).toEqual(["append", "constructor", "dump", "listForDevice"]);
  });
});

describe("result data", () => {
  it("maps the device's data keys of STATUS and LOCATE and drops everything else", () => {
    expect(parseResultData("STATUS", { vbat_mv: 12_600, locked: true, engine: false })).toEqual({
      batteryMv: 12_600,
      locked: true,
      engineRunning: false,
    });
    expect(parseResultData("STATUS", { vbat_mv: 9000, ignition: true, lat_e7: 1 })).toEqual({
      batteryMv: 9000,
      ignition: true,
    });
    // Wrong type or out of range: that key is dropped.
    expect(parseResultData("STATUS", { vbat_mv: 60_001, locked: 1, engine: true })).toEqual({
      engineRunning: true,
    });
    expect(parseResultData("STATUS", { vbat_mv: -1, other: true })).toBeNull();
    expect(parseResultData("LOCATE", { lat_e7: -479_184_123, lon_e7: -1_069_177_000 })).toEqual({
      latE7: -479_184_123,
      lonE7: -1_069_177_000,
    });
    expect(parseResultData("LOCATE", { lat_e7: 900_000_001, lon_e7: 0 })).toBeNull();
    expect(parseResultData("LOCATE", { lat_e7: 1 })).toBeNull();
    expect(parseResultData("LOCATE", { lat_e7: true, lon_e7: 0 })).toBeNull();
    expect(parseResultData("LOCK", { locked: true })).toBeNull();
    // Only the mapping table's own keys count, whatever JSON.parse produced.
    const odd = JSON.parse('{"__proto__":1,"constructor":true,"tostring":1}') as Record<
      string,
      number | boolean
    >;
    expect(parseResultData("STATUS", odd)).toBeNull();
  });
});

describe("firmware reply golden file (docs/specs/test-vectors/command-reply-v1.json)", () => {
  /** The signed command a reply names (other keys ignored here; the service checks the full shape). */
  const replyRefSchema = z.object({ cmd: z.enum(COMMAND_CODES), cmd_id: z.uuid(), ctr: z.number().int() });
  const goldenSchema = z.strictObject({
    note: z.string(),
    device_id: z.string(),
    replies: z
      .array(
        z.strictObject({
          name: z.string(),
          topic: z.enum(["ack", "result"]),
          json: z.string(),
          backend: z.strictObject({
            outcome: z.string(),
            status: z.string(),
            reason: z.string().optional(),
            result: z.record(z.string(), z.union([z.number(), z.boolean()])).optional(),
          }),
        }),
      )
      .min(1),
  });

  const loadGolden = async () => {
    const file = fileURLToPath(
      new URL("../../../docs/specs/test-vectors/command-reply-v1.json", import.meta.url),
    );
    return goldenSchema.parse(JSON.parse(await readFile(file, "utf8")));
  };

  it("accepts the exact bytes the firmware publishes, bound to the signed command", async () => {
    const golden = await loadGolden();
    expect(golden.device_id).toBe(DEVICE);
    const s = await setup({ consent: true });
    // A command the API created, as the template of the stored records (owner, binding, deadlines).
    await s.app.step.createCommand(s.auth, DEVICE, body("STATUS"));
    const template = s.app.repos.commands.dump()[0];
    if (template === undefined) throw new Error("no command stored");
    const created = new Set<string>();
    for (const r of golden.replies) {
      const msg = replyRefSchema.parse(JSON.parse(r.json));
      // Canonical: what the firmware sent is exactly the canonical JSON of its own value.
      expect(canonicalJson(JSON.parse(r.json)), r.name).toBe(r.json);
      if (!created.has(msg.cmd_id)) {
        created.add(msg.cmd_id);
        await s.app.repos.commands.create({
          ...template,
          id: msg.cmd_id,
          command: msg.cmd,
          ctr: msg.ctr,
          params: msg.cmd === "ENGINE_START" ? { garage_ack: true } : {},
          idempotencyKey: `golden-${msg.cmd_id}`,
          version: 1,
        });
      }
      expect(await reply(s.bridge, golden.device_id, r.topic, r.json), r.name).toBe(
        `cmd_${r.backend.outcome}`,
      );
      const view = await s.app.api.getCommand(s.auth, DEVICE, msg.cmd_id);
      expect(view.status, r.name).toBe(r.backend.status);
      expect(view.reason, r.name).toBe(r.backend.reason);
      expect(view.result, r.name).toEqual(r.backend.result);
    }
    expect(created.size).toBe(5);
  });

  it("refuses the golden replies for a command signed with another counter", async () => {
    const golden = await loadGolden();
    const s = await setup();
    await s.app.step.createCommand(s.auth, DEVICE, body("LOCK"));
    const template = s.app.repos.commands.dump()[0];
    if (template === undefined) throw new Error("no command stored");
    const lockAck = golden.replies.find((r) => r.name === "lock_ack");
    const lockResult = golden.replies.find((r) => r.name === "lock_result");
    if (lockAck === undefined || lockResult === undefined) throw new Error("golden replies missing");
    const id = replyRefSchema.parse(JSON.parse(lockAck.json)).cmd_id;
    // Stored under the same cmd_id but signed with another counter: neither reply may touch it.
    await s.app.repos.commands.create({
      ...template,
      id,
      command: "LOCK",
      ctr: 1023,
      idempotencyKey: "golden-a-0001",
    });
    expect(await reply(s.bridge, DEVICE, "ack", lockAck.json)).toBe("cmd_mismatch");
    expect(await reply(s.bridge, DEVICE, "result", lockResult.json)).toBe("cmd_mismatch");
    expect((await s.app.api.getCommand(s.auth, DEVICE, id)).status).toBe(template.status);
  });
});
