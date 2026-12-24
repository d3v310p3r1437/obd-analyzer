import { describe, expect, it, vi } from "vitest";
import {
  type CreateInviteDeps,
  accessErrorOf,
  createInvite,
  inviteBody,
  parseInviteCode,
  sharePurpose,
} from "../src/access/access-flow";
import { createAccessApi } from "../src/api/endpoints";
import { ApiError, type HttpFetch, createApiClient } from "../src/api/http";
import { AT, json } from "./telematics-fixtures";

const TOKEN = `inv_${"A".repeat(42)}Z`;
const INVITE = {
  inviteId: "0d3f8c3a-1f2b-4c5d-8e9f-0a1b2c3d4e5f",
  role: "driver",
  engineAllowed: false,
  label: "Bat",
  durationHours: null,
  createdAt: 1,
  expiresAt: 2,
  token: TOKEN,
};
const PROMPT = { message: "Confirm", cancelLabel: "Cancel" };

function deps(over: Partial<CreateInviteDeps> = {}): CreateInviteDeps & { calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    calls,
    api: {
      createInvite: async (deviceId, body, o) => {
        calls.push({ deviceId, body, o });
        return { ...INVITE, role: body.role };
      },
    },
    stepUp: { availability: async () => "ready", authenticate: async () => ({ ok: true }) },
    ...over,
  };
}

describe("invite codes", () => {
  it("finds the code in a pasted message and nothing else", () => {
    expect(parseInviteCode(TOKEN)).toBe(TOKEN);
    expect(parseInviteCode(`Машиныг хуваалцлаа: ${TOKEN} (24 цаг)`)).toBe(TOKEN);
    expect(parseInviteCode(`${TOKEN}A`)).toBeNull();
    expect(parseInviteCode(`x${TOKEN}`)).toBeNull();
    expect(parseInviteCode("inv_short")).toBeNull();
    expect(parseInviteCode("")).toBeNull();
  });
});

describe("invite body", () => {
  it("sends engine only for drivers, a length only for guests and no empty label", () => {
    const base = { engineAllowed: true, guestHours: 24 as const, label: "  " };
    expect(inviteBody({ ...base, role: "driver" })).toEqual({ role: "driver", engineAllowed: true });
    expect(inviteBody({ ...base, role: "viewer" })).toEqual({ role: "viewer" });
    expect(inviteBody({ ...base, role: "guest", label: " Ээж " })).toEqual({
      role: "guest",
      durationHours: 24,
      label: "Ээж",
    });
    expect(inviteBody({ ...base, role: "driver", engineAllowed: false })).toEqual({ role: "driver" });
  });
});

describe("creating an invite", () => {
  const draft = { role: "driver" as const, engineAllowed: false, guestHours: 24 as const, label: "Bat" };

  it("needs the phone's own gate first", async () => {
    const d = deps({
      stepUp: {
        availability: async () => "ready",
        authenticate: async () => ({ ok: false, reason: "cancelled" }),
      },
    });
    expect(await createInvite(d, "OBDA1", draft, PROMPT)).toEqual({ ok: false, error: "step_up_cancelled" });
    const none = deps({
      stepUp: {
        availability: async () => "not_enrolled",
        authenticate: async () => ({ ok: false, reason: "not_enrolled" }),
      },
    });
    expect(await createInvite(none, "OBDA1", draft, PROMPT)).toEqual({ ok: false, error: "step_up" });
    expect(d.calls).toEqual([]);
    expect(none.calls).toEqual([]);
  });

  it("adds a server proof for share:<device>:invite", async () => {
    const proof = vi.fn(async () => ({ ok: true as const, proof: "c.sig" }));
    const d = deps({ serverStepUp: { proof } });
    const r = await createInvite(d, "OBDA1", draft, PROMPT);
    expect(r.ok).toBe(true);
    expect(proof).toHaveBeenCalledWith(sharePurpose("OBDA1"));
    expect(sharePurpose("OBDA1")).toBe("share:OBDA1:invite");
    expect(d.calls).toEqual([
      { deviceId: "OBDA1", body: { role: "driver", label: "Bat" }, o: { stepUpProof: "c.sig" } },
    ]);
  });

  it("asks to sign in again without a step-up key, and stops on other proof failures", async () => {
    const noKey = deps({ serverStepUp: { proof: async () => ({ ok: false, error: "not_enrolled" }) } });
    expect(await createInvite(noKey, "OBDA1", draft, PROMPT)).toEqual({ ok: false, error: "sign_in_again" });
    expect(noKey.calls).toEqual([]);
    expect(accessErrorOf(new ApiError("conflict", { status: 409, serverCode: "step_up_not_enrolled" }))).toBe(
      "sign_in_again",
    );
    const offline = deps({ serverStepUp: { proof: async () => ({ ok: false, error: "network" }) } });
    expect(await createInvite(offline, "OBDA1", draft, PROMPT)).toEqual({ ok: false, error: "network" });
    expect(offline.calls).toEqual([]);
  });

  it("maps server refusals to screen texts", async () => {
    const d = deps({
      api: {
        createInvite: async () => {
          throw new ApiError("conflict", { status: 409, serverCode: "too_many_shares" });
        },
      },
    });
    expect(await createInvite(d, "OBDA1", draft, PROMPT)).toEqual({ ok: false, error: "too_many_shares" });
    expect(accessErrorOf(new ApiError("not_found", { status: 404 }))).toBe("not_found");
    expect(accessErrorOf(new ApiError("conflict", { status: 409, serverCode: "already_shared" }))).toBe(
      "already_shared",
    );
    expect(accessErrorOf(new ApiError("network"))).toBe("network");
    expect(accessErrorOf(new Error("x"))).toBe("failed");
  });
});

describe("access API", () => {
  it("calls the share routes with the step-up header and checks the token's shape", async () => {
    const calls: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
    const replies = [json(201, INVITE), json(200, []), json(204, null)];
    const fetch: HttpFetch = async (url, init) => {
      calls.push({
        url,
        method: init.method,
        headers: init.headers,
        ...(init.body ? { body: init.body } : {}),
      });
      return replies.shift() ?? json(500, null);
    };
    const api = createAccessApi(
      createApiClient({
        apiUrl: "https://api.example.mn",
        fetch,
        tokens: { getAccessToken: () => Promise.resolve(AT) },
      }),
    );
    const created = await api.createInvite(
      "OBDA1",
      { role: "driver" },
      { stepUpProof: `${"0".repeat(36)}.${"b".repeat(86)}` },
    );
    expect(created.token).toBe(TOKEN);
    expect(calls[0]?.url).toBe("https://api.example.mn/v1/devices/OBDA1/access/invites");
    expect(calls[0]?.headers["X-Obda-Step-Up"]).toBeDefined();
    expect(await api.listShared()).toEqual([]);
    expect(calls[1]?.url).toBe("https://api.example.mn/v1/access/shared");
    await api.endGrant("OBDA1", INVITE.inviteId);
    expect(calls[2]).toMatchObject({
      method: "DELETE",
      url: `https://api.example.mn/v1/devices/OBDA1/access/grants/${INVITE.inviteId}`,
    });
  });
});
