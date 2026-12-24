// State of the remote-control screen (P4-05): command buttons, step-up, sending, status tracking and the
// SMS fallback. Logic only (platform parts injected); the screen subscribes.
// SECURITY-REVIEW: the order "step-up -> build request (confirm: true) -> send" and "step-up -> reserve
// counter -> sign SMS -> composer" is enforced here and in request.ts / sms.ts.

import { createStore } from "zustand";
import type { CommandRequestBody, CommandsApi, SmsKeyApi } from "../api/endpoints";
import type { CommandView, SmsKeyGrant } from "../api/schemas";
import { normalizePhone } from "../auth/phone";
import {
  type CommandCode,
  type RemoteStartKnowledge,
  type StepUpAvailability,
  isCommandCode,
  learnFromOutcome,
  needsStepUp,
} from "./commands";
import {
  type BuildError,
  type CommandError,
  type RandomBytes,
  buildCommandRequest,
  commandErrorOf,
  isRetryable,
  newIdempotencyKey,
} from "./request";
import type { ComposeResult, SmsComposer } from "./sms-composer";
import {
  type DevicePhoneStore,
  type PendingSms,
  type SmsCounterStore,
  type SmsKeyStore,
  type SmsReplyCheck,
  type SmsSignError,
  type SmsSigner,
  checkSmsReply,
  smsAllowed,
} from "./sms";
import {
  STEP_UP_MAX_AGE_MS,
  type StepUpAuthenticator,
  type StepUpFailure,
  type StepUpProof,
  commandPurpose,
  consumeStepUp,
  requireStepUp,
  smsPurpose,
} from "./step-up";
import { type ServerProofError, type ServerStepUp } from "./server-step-up";
import {
  type SmsKeySetupError,
  type SmsKeyState,
  applySmsKeyGrant,
  reconcileSmsKey,
  smsKeyErrorOf,
  smsKeyPurpose,
} from "./sms-key";
import { type TrackEnd, type TrackOptions, trackCommand } from "./tracker";

export const HISTORY_LIMIT = 20;

export type Prompt = { message: string; cancelLabel: string };

/** Everything the screen can show as an error of the current command (`remote.error.<code>`). */
export type RemoteError =
  CommandError | BuildError | `step_up_${StepUpFailure}` | `server_step_up_${ServerProofError}`;

export type CurrentPhase =
  | "step_up"
  | "sending"
  /** POST failed in a way that may be retried with the same body. */
  | "send_failed"
  | "tracking"
  | "final"
  | "timed_out"
  | "lost"
  | "error";

export interface CurrentCommand {
  command: CommandCode;
  phase: CurrentPhase;
  view: CommandView | null;
  error: RemoteError | null;
  retryAfterSeconds: number | null;
}

export type SmsError =
  | SmsSignError
  | `step_up_${StepUpFailure}`
  | "no_phone"
  | "invalid_phone"
  | "sms_unavailable"
  | "compose_failed"
  | "store_failed"
  | "key_missing"
  | SmsKeySetupError
  | `server_step_up_${ServerProofError}`;

export interface SmsState {
  /** E.164 of the device SIM; the screen only ever shows it masked. */
  phone: string | null;
  /** A K_user is stored for this device. */
  configured: boolean;
  /**
   * `unknown` (server not asked or unreachable), `disabled` (the server delivers no SMS keys), `missing`
   * (none on the phone), `ready`, `rotated` (the stored key was for an older ownership period: dropped).
   */
  keyState: SmsKeyState;
  /** The phone can open an SMS composer. */
  available: boolean;
  busy: boolean;
  error: SmsError | null;
  pending: (PendingSms & { composed: ComposeResult }) | null;
  reply: SmsReplyCheck | null;
}

export interface RemoteState {
  deviceId: string | null;
  stepUp: StepUpAvailability;
  remoteStart: RemoteStartKnowledge;
  unsupported: CommandCode[];
  lastRemoteStartAt: number | null;
  history: { status: "idle" | "loading" | "ready" | "error"; items: CommandView[] };
  current: CurrentCommand | null;
  sms: SmsState;
  /** Loads step-up availability, recent commands and the SMS setup of one device. */
  open(deviceId: string): Promise<void>;
  /** Step-up when needed, then POST and follow the command until a final status. */
  send(command: CommandCode, options: { garageAck?: boolean; prompt: Prompt }): Promise<void>;
  /** Sends the same request again (same idempotency key) after a retryable failure. */
  retry(): Promise<void>;
  /** Polls the current command again after a timeout or lost connection. */
  refresh(): Promise<void>;
  dismiss(): void;
  savePhone(raw: string): Promise<boolean>;
  clearPhone(): Promise<void>;
  sendSms(command: CommandCode, prompt: Prompt): Promise<void>;
  /** Step-up, then fetch K_user from the server into the secure store (proposal, device-provisioning §9). */
  setupSmsKey(prompt: Prompt): Promise<void>;
  checkReply(text: string): Promise<void>;
  /** Stops polling and forgets the device (screen closed, sign-out). */
  clear(): void;
}

export interface RemoteDeps {
  api: CommandsApi;
  stepUp: StepUpAuthenticator;
  signer: SmsSigner;
  keys: SmsKeyStore;
  phones: DevicePhoneStore;
  composer: SmsComposer;
  now?(): number;
  random?: RandomBytes;
  sleep?(ms: number, signal: AbortSignal): Promise<void>;
  trackOptions?: TrackOptions;
  /** Server-checked step-up proofs for UNLOCK/ENGINE_* (absent: only `confirm: true`, as before). */
  serverStepUp?: ServerStepUp;
  /** The web build: UNLOCK / ENGINE_* are refused here before any prompt (the server refuses them too). */
  webClient?: boolean;
  /** SMS key delivery from the server; absent = the key can only come from elsewhere. */
  smsKeys?: SmsKeyApi;
  /** Needed with `smsKeys`: the delivered counter floor is written here. */
  counters?: SmsCounterStore;
}

/** Facts the recent command history tells about the device (newest first or any order). */
export function historyFacts(items: readonly CommandView[]): {
  lastRemoteStartAt: number | null;
  remoteStartAbsent: boolean;
  unsupported: CommandCode[];
} {
  const sorted = [...items].sort((a, b) => b.createdAt - a.createdAt);
  let lastRemoteStartAt: number | null = null;
  let engineSeen = false;
  let remoteStartAbsent = false;
  const unsupported = new Set<CommandCode>();
  for (const item of sorted) {
    if (!isCommandCode(item.command)) continue;
    const learned = learnFromOutcome(item.command, item.status, item.reason ?? null);
    if (learned.remoteStartAbsent) remoteStartAbsent = true;
    if (learned.unsupported) unsupported.add(item.command);
    // The newest successful start/stop decides whether a remote-start session may be open.
    if (!engineSeen && item.status === "succeeded") {
      if (item.command === "ENGINE_START") {
        lastRemoteStartAt = item.updatedAt;
        engineSeen = true;
      } else if (item.command === "ENGINE_STOP") {
        engineSeen = true;
      }
    }
  }
  return { lastRemoteStartAt, remoteStartAbsent, unsupported: [...unsupported] };
}

const emptySms: SmsState = {
  phone: null,
  configured: false,
  keyState: "unknown",
  available: false,
  busy: false,
  error: null,
  pending: null,
  reply: null,
};

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done);
  });
}

export function createRemoteStore(deps: RemoteDeps) {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  let controller: AbortController | null = null;
  /** The body of the current tap, kept for a retry with the same idempotency key. */
  let lastBody: CommandRequestBody | null = null;
  /** When the local step-up of the current tap succeeded (a retry may get a new server proof until 60 s). */
  let lastStepUpAt: number | null = null;

  return createStore<RemoteState>()((set, get) => {
    const patchCurrent = (patch: Partial<CurrentCommand>) =>
      set((s) => (s.current ? { current: { ...s.current, ...patch } } : {}));

    const patchSms = (patch: Partial<SmsState>) => set((s) => ({ sms: { ...s.sms, ...patch } }));

    const learn = (view: CommandView) => {
      if (!isCommandCode(view.command)) return;
      const learned = learnFromOutcome(view.command, view.status, view.reason ?? null);
      set((s) => ({
        remoteStart: learned.remoteStartAbsent ? "absent" : s.remoteStart,
        unsupported:
          learned.unsupported && !s.unsupported.includes(view.command as CommandCode)
            ? [...s.unsupported, view.command as CommandCode]
            : s.unsupported,
        lastRemoteStartAt:
          view.status === "succeeded" && view.command === "ENGINE_START"
            ? view.updatedAt
            : view.status === "succeeded" && view.command === "ENGINE_STOP"
              ? null
              : s.lastRemoteStartAt,
      }));
    };

    const finish = (end: TrackEnd) => {
      const view = end.view;
      switch (end.kind) {
        case "final":
          patchCurrent({ phase: "final", view });
          learn(view);
          break;
        case "timed_out":
          patchCurrent({ phase: "timed_out", view });
          break;
        case "lost":
          patchCurrent({ phase: "lost", view, error: end.error });
          break;
        case "error":
          patchCurrent({ phase: "error", view, error: end.error });
          break;
        case "cancelled":
          break;
      }
      set((s) => ({
        history: {
          ...s.history,
          items: [view, ...s.history.items.filter((i) => i.commandId !== view.commandId)],
        },
      }));
    };

    const follow = async (deviceId: string, view: CommandView) => {
      controller?.abort();
      const own = new AbortController();
      controller = own;
      patchCurrent({ phase: "tracking", view, error: null, retryAfterSeconds: null });
      const end = await trackCommand(
        {
          getCommand: (commandId, signal) => deps.api.getCommand(deviceId, commandId, { signal }),
          now,
          sleep,
        },
        view,
        (v) => {
          if (controller === own) patchCurrent({ view: v });
        },
        own.signal,
        deps.trackOptions,
      );
      if (controller === own && get().deviceId === deviceId) finish(end);
    };

    /**
     * The server proof for a high-risk command, after the local gate. `undefined` = send without one (no
     * server step-up wired). A session without a key gets `server_step_up_not_enrolled` (sign in again): the
     * server requires the proof by default (STEP_UP_REQUIRED=1), so the request would only be refused.
     */
    const serverProof = async (
      deviceId: string,
      command: CommandCode,
    ): Promise<{ ok: true; proof: string | undefined } | { ok: false }> => {
      if (!deps.serverStepUp || !needsStepUp(command)) return { ok: true, proof: undefined };
      const r = await deps.serverStepUp.proof(commandPurpose(deviceId, command));
      if (r.ok) return { ok: true, proof: r.proof };
      patchCurrent({
        phase: r.error === "network" || r.error === "rate_limited" ? "send_failed" : "error",
        error: `server_step_up_${r.error}`,
        retryAfterSeconds: r.retryAfterSeconds ?? null,
      });
      return { ok: false };
    };

    const post = async (deviceId: string, body: CommandRequestBody) => {
      patchCurrent({ phase: "sending", error: null, retryAfterSeconds: null });
      let view: CommandView;
      try {
        const command = isCommandCode(body.command) ? body.command : null;
        const proof =
          command === null ? { ok: true as const, proof: undefined } : await serverProof(deviceId, command);
        if (!proof.ok || get().deviceId !== deviceId) return;
        view =
          proof.proof === undefined
            ? await deps.api.sendCommand(deviceId, body)
            : await deps.api.sendCommand(deviceId, body, { stepUpProof: proof.proof });
      } catch (err) {
        if (get().deviceId !== deviceId) return;
        const { error, retryAfterSeconds } = commandErrorOf(err);
        if (error === "unsupported" && isCommandCode(body.command)) {
          const command = body.command;
          set((s) => ({
            unsupported: s.unsupported.includes(command) ? s.unsupported : [...s.unsupported, command],
          }));
        }
        patchCurrent({
          phase: isRetryable(error) ? "send_failed" : "error",
          error,
          retryAfterSeconds: retryAfterSeconds ?? null,
        });
        return;
      }
      if (get().deviceId !== deviceId) return;
      await follow(deviceId, view);
    };

    return {
      deviceId: null,
      stepUp: "checking",
      remoteStart: "unknown",
      unsupported: [],
      lastRemoteStartAt: null,
      history: { status: "idle", items: [] },
      current: null,
      sms: emptySms,

      async open(deviceId) {
        if (get().deviceId !== deviceId) {
          get().clear();
          set({ deviceId });
        }
        set((s) => ({ history: { ...s.history, status: "loading" } }));
        const [stepUp, history, phone, stored, available, keyStatus] = await Promise.all([
          deps.stepUp.availability().catch(() => "unavailable" as const),
          deps.api.listCommands(deviceId, HISTORY_LIMIT).catch(() => null),
          deps.phones.load(deviceId).catch(() => null),
          deps.keys.load(deviceId).catch(() => null),
          deps.composer.isAvailable().catch(() => false),
          deps.smsKeys ? deps.smsKeys.status(deviceId).catch(() => null) : Promise.resolve(null),
        ]);
        if (get().deviceId !== deviceId) return;
        // A key of an older ownership period (other kid) can never work again: drop it.
        const reconciled = reconcileSmsKey(stored?.kid ?? null, keyStatus);
        let credential = stored;
        if (reconciled.drop) {
          await deps.keys.clear(deviceId).catch(() => undefined);
          credential = null;
          if (get().deviceId !== deviceId) return;
        }
        const keyState: SmsKeyState =
          !deps.smsKeys && reconciled.state === "unknown" ? "missing" : reconciled.state;
        const facts = historyFacts(history?.items ?? []);
        set((s) => ({
          stepUp,
          history: history ? { status: "ready", items: history.items } : { ...s.history, status: "error" },
          remoteStart: facts.remoteStartAbsent ? "absent" : s.remoteStart,
          unsupported: [...new Set([...s.unsupported, ...facts.unsupported])],
          lastRemoteStartAt: history ? facts.lastRemoteStartAt : s.lastRemoteStartAt,
          sms: { ...s.sms, phone, configured: credential !== null, keyState, available },
        }));
      },

      async send(command, options) {
        const deviceId = get().deviceId;
        if (deviceId === null) return;
        const phase = get().current?.phase;
        if (phase === "step_up" || phase === "sending" || phase === "tracking") return;
        lastBody = null;
        lastStepUpAt = null;
        if (deps.webClient === true && needsStepUp(command)) {
          set({
            current: { command, phase: "error", view: null, error: "web_client", retryAfterSeconds: null },
          });
          return;
        }
        set({ current: { command, phase: "step_up", view: null, error: null, retryAfterSeconds: null } });

        let stepUpProof: StepUpProof | null = null;
        if (needsStepUp(command)) {
          const gate = await requireStepUp(
            deps.stepUp,
            commandPurpose(deviceId, command),
            options.prompt,
            now,
          );
          if (get().deviceId !== deviceId) return;
          if (!gate.ok) {
            if (gate.reason === "not_enrolled" || gate.reason === "unavailable") set({ stepUp: gate.reason });
            patchCurrent({ phase: "error", error: `step_up_${gate.reason}` });
            return;
          }
          stepUpProof = gate.proof;
          lastStepUpAt = gate.proof.at;
        }
        const built = buildCommandRequest(
          {
            deviceId,
            command,
            ...(options.garageAck !== undefined ? { garageAck: options.garageAck } : {}),
            stepUp: stepUpProof,
            idempotencyKey: newIdempotencyKey(deps.random),
          },
          now(),
        );
        if (!built.ok) {
          patchCurrent({ phase: "error", error: built.error });
          return;
        }
        lastBody = built.body;
        await post(deviceId, built.body);
      },

      async retry() {
        const { deviceId, current } = get();
        if (deviceId === null || current?.phase !== "send_failed" || lastBody === null) return;
        // A server proof is single-use, so a retry needs a new one; only within the local step-up's
        // lifetime, otherwise the user confirms again with a new tap.
        if (
          deps.serverStepUp &&
          isCommandCode(lastBody.command) &&
          needsStepUp(lastBody.command) &&
          (lastStepUpAt === null || now() - lastStepUpAt > STEP_UP_MAX_AGE_MS)
        ) {
          patchCurrent({ phase: "error", error: "step_up_required" });
          return;
        }
        await post(deviceId, lastBody);
      },

      async refresh() {
        const { deviceId, current } = get();
        if (deviceId === null || !current?.view) return;
        if (current.phase !== "timed_out" && current.phase !== "lost") return;
        await follow(deviceId, current.view);
      },

      dismiss() {
        const phase = get().current?.phase;
        if (phase === "step_up" || phase === "sending") return;
        controller?.abort();
        controller = null;
        lastBody = null;
        set({ current: null });
      },

      async savePhone(raw) {
        const deviceId = get().deviceId;
        if (deviceId === null) return false;
        const phone = normalizePhone(raw);
        if (!phone.ok) {
          patchSms({ error: "invalid_phone" });
          return false;
        }
        try {
          await deps.phones.save(deviceId, phone.e164);
        } catch {
          patchSms({ error: "store_failed" });
          return false;
        }
        patchSms({ phone: phone.e164, error: null });
        return true;
      },

      async clearPhone() {
        const deviceId = get().deviceId;
        if (deviceId === null) return;
        await deps.phones.clear(deviceId).catch(() => undefined);
        patchSms({ phone: null, error: null });
      },

      async sendSms(command, prompt) {
        const deviceId = get().deviceId;
        const sms = get().sms;
        if (deviceId === null || sms.busy) return;
        if (!smsAllowed(command)) return patchSms({ error: "not_allowed" });
        if (!sms.configured) return patchSms({ error: "not_configured" });
        if (sms.phone === null) return patchSms({ error: "no_phone" });
        if (!sms.available) return patchSms({ error: "sms_unavailable" });
        patchSms({ busy: true, error: null, reply: null });
        try {
          // Step-up before anything is signed or a counter is used (SECURITY.md §3).
          const gate = await requireStepUp(deps.stepUp, smsPurpose(deviceId, command), prompt, now);
          if (!gate.ok) return patchSms({ error: `step_up_${gate.reason}` });
          const signed = await deps.signer.sign(deviceId, command, gate.proof);
          if (!signed.ok) return patchSms({ error: signed.error });
          // The counter is spent from here on, whatever the composer answers.
          patchSms({ pending: { command, ctr: signed.ctr, composed: "unknown" } });
          let composed: ComposeResult;
          try {
            composed = await deps.composer.compose(sms.phone, signed.text);
          } catch {
            return patchSms({ error: "compose_failed" });
          }
          patchSms({ pending: { command, ctr: signed.ctr, composed } });
        } finally {
          patchSms({ busy: false });
        }
      },

      async setupSmsKey(prompt) {
        const deviceId = get().deviceId;
        if (deviceId === null || get().sms.busy) return;
        const { smsKeys, serverStepUp, counters } = deps;
        if (!smsKeys || !serverStepUp || !counters) return patchSms({ error: "key_unavailable" });
        patchSms({ busy: true, error: null });
        try {
          const purpose = smsKeyPurpose(deviceId);
          // 1. The phone's own biometric/PIN, then 2. the server-checked proof made with the session key.
          const gate = await requireStepUp(deps.stepUp, purpose, prompt, now);
          if (!gate.ok) return patchSms({ error: `step_up_${gate.reason}` });
          if (!consumeStepUp(gate.proof, purpose, now())) return patchSms({ error: "step_up_required" });
          const proof = await serverStepUp.proof(purpose);
          if (get().deviceId !== deviceId) return;
          if (!proof.ok) return patchSms({ error: `server_step_up_${proof.error}` });
          let grant: SmsKeyGrant;
          try {
            grant = await smsKeys.issue(deviceId, proof.proof);
          } catch (err) {
            return patchSms({ error: smsKeyErrorOf(err) });
          }
          if (get().deviceId !== deviceId) return;
          const applied = await applySmsKeyGrant(deps.keys, counters, deviceId, grant);
          if (applied !== "ok")
            return patchSms({ error: applied === "invalid" ? "key_setup_failed" : "store_failed" });
          patchSms({ configured: true, keyState: "ready", error: null });
        } finally {
          if (get().deviceId === deviceId) patchSms({ busy: false });
        }
      },

      async checkReply(text) {
        const deviceId = get().deviceId;
        const pending = get().sms.pending;
        if (deviceId === null || pending === null) return;
        const credential = await deps.keys.load(deviceId).catch(() => null);
        if (!credential) return patchSms({ error: "key_missing", reply: null });
        patchSms({ reply: checkSmsReply(text, credential, deviceId, pending), error: null });
      },

      clear() {
        controller?.abort();
        controller = null;
        lastBody = null;
        set({
          deviceId: null,
          stepUp: "checking",
          remoteStart: "unknown",
          unsupported: [],
          lastRemoteStartAt: null,
          history: { status: "idle", items: [] },
          current: null,
          sms: emptySms,
        });
      },
    };
  });
}
