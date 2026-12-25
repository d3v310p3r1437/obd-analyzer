import { describe, expect, it, vi } from "vitest";
import {
  type CreateInviteDeps,
  accessErrorOf,
  activityActor,
  activityWhat,
  approveShare,
  defaultLocationAllowed,
  setShareLocation,
  createInvite,
  inviteBody,
  parseInviteCode,
  sharePurpose,
} from "../src/access/access-flow";
import { createAccessApi } from "../src/api/endpoints";
import { SHARE_ROLES } from "../src/api/schemas";
import { ApiError, type HttpFetch, createApiClient } from "../src/api/http";
import { AT, json } from "./telematics-fixtures";

const TOKEN = `inv_${"A".repeat(42)}Z`;
const INVITE = {
  inviteId: "0d3f8c3a-1f2b-4c5d-8e9f-0a1b2c3d4e5f",
  role: "driver",
  engineAllowed: false,
  locationAllowed: true,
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
    const base = { engineAllowed: true, guestHours: 24 as const, label: "  ", locationAllowed: false };
    expect(inviteBody({ ...base, role: "driver" })).toEqual({
      role: "driver",
      engineAllowed: true,
      locationAllowed: false,
    });
    expect(inviteBody({ ...base, role: "viewer" })).toEqual({ role: "viewer", locationAllowed: false });
    expect(inviteBody({ ...base, role: "guest", label: " Ээж ", locationAllowed: true })).toEqual({
      role: "guest",
      durationHours: 24,
      label: "Ээж",
      locationAllowed: true,
    });
    expect(inviteBody({ ...base, role: "driver", engineAllowed: false })).toEqual({
      role: "driver",
      locationAllowed: false,
    });
    // The position defaults the screen starts from (server: drivers on, viewers and guests off).
    expect(SHARE_ROLES.map(defaultLocationAllowed)).toEqual([true, false, false]);
  });
});

describe("creating an invite", () => {
  const draft = {
    role: "driver" as const,
    engineAllowed: false,
    locationAllowed: true,
    guestHours: 24 as const,
    label: "Bat",
  };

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
      {
        deviceId: "OBDA1",
        body: { role: "driver", locationAllowed: true, label: "Bat" },
        o: { stepUpProof: "c.sig" },
      },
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

describe("the owner's fleet view and activity feed (SECURITY-REVIEW area 4)", () => {
  const GRANT = "0d3f8c3a-1f2b-4c5d-8e9f-0a1b2c3d4e5f";
  const ORG = "1d3f8c3a-1f2b-4c5d-8e9f-0a1b2c3d4e5f";

  it("calls the owner's fleet and activity routes and checks what comes back", async () => {
    const calls: { url: string; method: string }[] = [];
    const replies = [
      json(200, [
        {
          linkId: GRANT,
          orgId: ORG,
          orgName: "Hurdan",
          groupId: null,
          groupName: null,
          createdAt: 1,
          yourRole: "owner",
          keyHolders: [
            {
              memberId: GRANT,
              role: "driver",
              label: null,
              commands: ["LOCK"],
              engineAllowed: false,
              engineEligible: true,
              keySlot: true,
            },
          ],
        },
      ]),
      json(204, null),
      json(200, [
        {
          at: 5,
          source: "command",
          event: "denied",
          actor: { kind: "share", grantId: GRANT, role: "viewer", label: "Bat" },
          command: "UNLOCK",
          reason: "role_not_allowed",
        },
      ]),
      json(200, [{ at: 5, source: "command", event: "denied", actor: { kind: "share", userId: "x" } }]),
    ];
    const fetch: HttpFetch = async (url, init) => {
      calls.push({ url, method: init.method });
      return replies.shift() ?? json(500, null);
    };
    const api = createAccessApi(
      createApiClient({
        apiUrl: "https://api.example.mn",
        fetch,
        tokens: { getAccessToken: () => Promise.resolve(AT) },
      }),
    );
    const [fleet] = await api.carOrgs("OBDA1");
    expect(fleet?.keyHolders[0]?.role).toBe("driver");
    expect(calls[0]).toEqual({ url: "https://api.example.mn/v1/devices/OBDA1/orgs", method: "GET" });
    await api.leaveOrg("OBDA1", ORG);
    expect(calls[1]).toEqual({
      url: `https://api.example.mn/v1/devices/OBDA1/orgs/${ORG}`,
      method: "DELETE",
    });
    expect((await api.activity("OBDA1"))[0]?.reason).toBe("role_not_allowed");
    expect(calls[2]?.url).toBe("https://api.example.mn/v1/devices/OBDA1/activity");
    // A malformed entry is refused, not shown.
    await expect(api.activity("OBDA1")).rejects.toBeInstanceOf(ApiError);
  });

  it("puts each entry in words: who, which command, what came of it", () => {
    const t = (key: string, values?: Record<string, string | number>) =>
      values === undefined ? key : `${key}${JSON.stringify(values)}`;
    expect(activityActor({ kind: "you" }, t)).toBe("access.activity.actor.you");
    expect(activityActor({ kind: "share", grantId: GRANT, role: "guest", label: "Ээж" }, t)).toBe("Ээж");
    expect(activityActor({ kind: "share", grantId: GRANT, role: "guest", label: null }, t)).toBe(
      "access.role.guest",
    );
    expect(
      activityActor({ kind: "member", orgId: ORG, orgName: "Hurdan", role: "driver", label: null }, t),
    ).toBe('access.activity.actor.member{"name":"orgs.role.driver","org":"Hurdan"}');

    const base = { at: 1, actor: { kind: "you" as const } };
    expect(activityWhat({ ...base, source: "command", event: "created", command: "LOCATE" }, t)).toBe(
      'access.activity.sent{"command":"LOCATE"}',
    );
    expect(
      activityWhat(
        {
          ...base,
          source: "command",
          event: "completed",
          command: "UNLOCK",
          status: "rejected",
          reason: "PRECOND",
        },
        t,
      ),
    ).toBe(
      'access.activity.doneReason{"command":"UNLOCK","result":"access.activity.result.rejected","reason":"PRECOND"}',
    );
    expect(
      activityWhat({ ...base, source: "access", event: "invite_accepted", shareRole: "driver" }, t),
    ).toBe('access.activity.access.invite_accepted{"role":"access.role.driver"}');
    expect(activityWhat({ ...base, source: "fleet", event: "something_new", orgName: "Hurdan" }, t)).toBe(
      'access.activity.fleet.other{"org":"Hurdan"}',
    );
  });
});

describe("approving who joined and the position switch (SECURITY-REVIEW area 4)", () => {
  const GRANT = "0d3f8c3a-1f2b-4c5d-8e9f-0a1b2c3d4e5f";
  const VIEW = {
    grantId: GRANT,
    role: "driver" as const,
    engineAllowed: true,
    locationAllowed: true,
    pending: false,
    label: null,
    createdAt: 1,
    expiresAt: null,
  };

  function changeDeps(gate: boolean) {
    const calls: { kind: string; o: unknown; purpose?: string }[] = [];
    return {
      calls,
      deps: {
        api: {
          approveGrant: async (_d: string, _g: string, o?: unknown) => {
            calls.push({ kind: "approve", o });
            return VIEW;
          },
          setGrantLocation: async (_d: string, _g: string, allowed: boolean, o?: unknown) => {
            calls.push({ kind: `location:${String(allowed)}`, o });
            return { ...VIEW, locationAllowed: allowed };
          },
        },
        stepUp: {
          availability: async () => "ready" as const,
          authenticate: async () =>
            gate ? { ok: true as const } : { ok: false as const, reason: "cancelled" as const },
        },
        serverStepUp: {
          proof: async (purpose: string) => {
            calls.push({ kind: "proof", o: null, purpose });
            return { ok: true as const, proof: "c.sig" };
          },
        },
      },
    };
  }

  it("approves with the phone's gate and a proof made for this share", async () => {
    const { deps: d, calls } = changeDeps(true);
    expect(await approveShare(d, "OBDA1", GRANT, PROMPT)).toEqual({ ok: true, grant: VIEW });
    expect(calls).toEqual([
      { kind: "proof", o: null, purpose: `share:OBDA1:approve:${GRANT}` },
      { kind: "approve", o: { stepUpProof: "c.sig" } },
    ]);
    const cancelled = changeDeps(false);
    expect(await approveShare(cancelled.deps, "OBDA1", GRANT, PROMPT)).toEqual({
      ok: false,
      error: "step_up_cancelled",
    });
    expect(cancelled.calls).toEqual([]);
  });

  it("asks for confirmation only to turn the position on", async () => {
    const { deps: d, calls } = changeDeps(false);
    expect(await setShareLocation(d, "OBDA1", GRANT, false, PROMPT)).toMatchObject({ ok: true });
    expect(calls).toEqual([{ kind: "location:false", o: {} }]);
    expect(await setShareLocation(d, "OBDA1", GRANT, true, PROMPT)).toEqual({
      ok: false,
      error: "step_up_cancelled",
    });
    const on = changeDeps(true);
    await setShareLocation(on.deps, "OBDA1", GRANT, true, PROMPT);
    expect(on.calls).toEqual([
      { kind: "proof", o: null, purpose: `share:OBDA1:locate:${GRANT}` },
      { kind: "location:true", o: { stepUpProof: "c.sig" } },
    ]);
  });
});
