import { describe, expect, it, vi } from "vitest";
import { createOrgsApi } from "../src/api/endpoints";
import { ApiError, type HttpFetch, createApiClient } from "../src/api/http";
import {
  type OrgFlowDeps,
  addCar,
  assignableGroups,
  needsGroup,
  carTitle,
  engineCandidates,
  invitableRoles,
  inviteMember,
  makeServiceCode,
  managesOrg,
  memberChange,
  orgErrorOf,
  parseCode,
  setEngine,
  showsFleetLocationNotice,
  transferOrg,
} from "../src/orgs/org-flow";
import { AT, json } from "./telematics-fixtures";

const ORG = "0d3f8c3a-1f2b-4c5d-8e9f-0a1b2c3d4e5f";
const GROUP = "1d3f8c3a-1f2b-4c5d-8e9f-0a1b2c3d4e5f";
const OTHER_GROUP = "2d3f8c3a-1f2b-4c5d-8e9f-0a1b2c3d4e5f";
const ORG_TOKEN = `org_${"A".repeat(42)}Z`;
const SVC_TOKEN = `svc_${"B".repeat(42)}Q`;
const PROMPT = { message: "Confirm", cancelLabel: "Cancel" };
const INVITE = {
  inviteId: "3d3f8c3a-1f2b-4c5d-8e9f-0a1b2c3d4e5f",
  role: "driver",
  groupIds: [GROUP],
  label: null,
  createdAt: 1,
  expiresAt: 2,
  token: ORG_TOKEN,
};
const CAR = {
  linkId: "4d3f8c3a-1f2b-4c5d-8e9f-0a1b2c3d4e5f",
  kind: "fleet",
  deviceId: "OBDA1",
  groupId: GROUP,
  vehicle: { make: "Hyundai", model: "Porter", year: 2019 },
  status: "active",
  locationConsent: true,
  lastSeenAt: null,
  expiresAt: null,
  commands: ["STATUS", "LOCATE"],
  keySlot: true,
  latest: { ts: 5, speedKmh: 0, motion: false, dtcs: ["P0420"] },
};

function deps(over: Partial<OrgFlowDeps> = {}): OrgFlowDeps & { calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    calls,
    api: {
      createInvite: async (orgId, body, o) => {
        calls.push({ orgId, body, o });
        return { ...INVITE, role: body.role };
      },
      addDevice: async (orgId, body, o) => {
        calls.push({ orgId, body, o });
        return { ...CAR, kind: "fleet" as const };
      },
      setEngine: async (orgId, deviceId, body, o) => {
        calls.push({ orgId, deviceId, body, o });
        return { ...CAR, kind: "fleet" as const, engineMemberIds: body.allowed ? [body.memberId] : [] };
      },
      transfer: async (orgId, memberId, o) => {
        calls.push({ orgId, memberId, o });
        return {
          orgId,
          kind: "fleet" as const,
          name: "Hurdan",
          memberId: GROUP,
          role: "admin" as const,
          createdAt: 1,
          groups: [],
          groupIds: [],
          memberCount: 2,
          deviceCount: 0,
        };
      },
      createServiceToken: async (deviceId, body, o) => {
        calls.push({ deviceId, body, o });
        return {
          tokenId: INVITE.inviteId,
          token: SVC_TOKEN,
          durationHours: body.durationHours ?? 24,
          expiresAt: 9,
        };
      },
    },
    stepUp: { availability: async () => "ready", authenticate: async () => ({ ok: true }) },
    ...over,
  };
}

describe("codes", () => {
  it("finds the code of the expected kind in a pasted message and nothing else", () => {
    expect(parseCode("org", `Урилга: ${ORG_TOKEN} (3 хоног)`)).toBe(ORG_TOKEN);
    expect(parseCode("svc", SVC_TOKEN)).toBe(SVC_TOKEN);
    expect(parseCode("svc", ORG_TOKEN)).toBeNull();
    expect(parseCode("org", `${ORG_TOKEN}A`)).toBeNull();
    expect(parseCode("org", `x${ORG_TOKEN}`)).toBeNull();
    expect(parseCode("org", "org_short")).toBeNull();
  });
});

describe("roles on the screen", () => {
  it("offers only the roles the caller may hand out in this kind of organization", () => {
    expect(invitableRoles("fleet", "owner")).toEqual([
      "admin",
      "fleet_manager",
      "supervisor",
      "mechanic",
      "driver",
      "viewer",
    ]);
    expect(invitableRoles("fleet", "admin")).not.toContain("admin");
    expect(invitableRoles("fleet", "fleet_manager")).toEqual(["driver", "viewer"]);
    expect(invitableRoles("workshop", "owner")).toEqual(["admin", "mechanic"]);
    expect(invitableRoles("workshop", "admin")).toEqual(["mechanic"]);
    expect(invitableRoles("fleet", "driver")).toEqual([]);
    expect(managesOrg("admin")).toBe(true);
    expect(managesOrg("fleet_manager")).toBe(false);
  });

  it("lets a fleet manager assign only their own groups", () => {
    const groups = [
      { groupId: GROUP, name: "Darkhan" },
      { groupId: OTHER_GROUP, name: "Erdenet" },
    ];
    expect(assignableGroups(groups, "fleet_manager", [GROUP])).toEqual([groups[0]]);
    expect(assignableGroups(groups, "admin", [])).toEqual(groups);
    // Fleet managers must put people in a group; owners and admins may leave them in none.
    expect(needsGroup("fleet", "fleet_manager")).toBe(true);
    expect(needsGroup("fleet", "admin")).toBe(false);
    expect(needsGroup("fleet", "owner")).toBe(false);
    expect(needsGroup("workshop", "owner")).toBe(false);
  });

  it("names a car by its vehicle, else its device id", () => {
    expect(carTitle(CAR)).toBe("Hyundai Porter 2019");
    expect(carTitle({ ...CAR, vehicle: null })).toBe("OBDA1");
  });
});

describe("editing members and engine start", () => {
  const member = (
    memberId: string,
    role: "driver" | "viewer" | "fleet_manager",
    groupIds: string[],
    you = false,
  ) => ({
    memberId,
    role,
    groupIds,
    label: null,
    createdAt: 1,
    you,
  });

  it("offers engine start only to fleet managers and drivers of the car's group, not to the owner", () => {
    const members = [
      member("a", "driver", [GROUP]),
      member("b", "viewer", [GROUP]),
      member("c", "driver", [OTHER_GROUP]),
      member("d", "fleet_manager", [GROUP, OTHER_GROUP]),
      member("e", "fleet_manager", [GROUP], true),
    ];
    expect(engineCandidates(members, GROUP).map((m) => m.memberId)).toEqual(["a", "d"]);
    expect(engineCandidates(members, null)).toEqual([]);
  });

  it("sends only what changed for a member", () => {
    const current = { role: "driver" as const, groupIds: [GROUP] };
    expect(memberChange(current, { role: "driver", groupIds: [GROUP] })).toBeNull();
    expect(memberChange(current, { role: "viewer", groupIds: [GROUP] })).toEqual({ role: "viewer" });
    expect(memberChange(current, { role: "driver", groupIds: [OTHER_GROUP, OTHER_GROUP] })).toEqual({
      groupIds: [OTHER_GROUP],
    });
    expect(memberChange(current, { role: "driver", groupIds: [] })).toEqual({ groupIds: [] });
  });

  it("turns engine start on and off only through the phone's gate and the car's step-up", async () => {
    const proof = vi.fn(async () => ({ ok: true as const, proof: "c.sig" }));
    const d = deps({ serverStepUp: { proof } });
    const on = await setEngine(d, ORG, "OBDA1", "a", true, PROMPT);
    expect(on.ok && on.value.engineMemberIds).toEqual(["a"]);
    expect(proof).toHaveBeenLastCalledWith("share:OBDA1:engine:a");
    expect(d.calls[0]).toEqual({
      orgId: ORG,
      deviceId: "OBDA1",
      body: { memberId: "a", allowed: true },
      o: { stepUpProof: "c.sig" },
    });
    const cancelled = deps({
      stepUp: {
        availability: async () => "ready",
        authenticate: async () => ({ ok: false, reason: "cancelled" }),
      },
    });
    expect(await setEngine(cancelled, ORG, "OBDA1", "a", false, PROMPT)).toEqual({
      ok: false,
      error: "step_up_cancelled",
    });
    expect(cancelled.calls).toEqual([]);
  });
});

describe("handing out access", () => {
  it("passes the phone's gate and a server proof for the organization or the car", async () => {
    const proof = vi.fn(async () => ({ ok: true as const, proof: "c.sig" }));
    const d = deps({ serverStepUp: { proof } });
    const r = await inviteMember(
      d,
      ORG,
      { role: "driver", groupIds: [GROUP, GROUP], label: "  Bat " },
      PROMPT,
    );
    expect(r.ok && r.value.token).toBe(ORG_TOKEN);
    expect(proof).toHaveBeenLastCalledWith(`org:${ORG}:invite`);
    expect(d.calls[0]).toEqual({
      orgId: ORG,
      body: { role: "driver", groupIds: [GROUP], label: "Bat" },
      o: { stepUpProof: "c.sig" },
    });

    expect((await addCar(d, ORG, "OBDA1", null, PROMPT)).ok).toBe(true);
    expect(proof).toHaveBeenLastCalledWith(`share:OBDA1:org:${ORG}`);
    expect(d.calls[1]).toEqual({ orgId: ORG, body: { deviceId: "OBDA1" }, o: { stepUpProof: "c.sig" } });

    const moved = await transferOrg(d, ORG, GROUP, PROMPT);
    expect(moved.ok && moved.value.role).toBe("admin");
    expect(proof).toHaveBeenLastCalledWith(`org:${ORG}:transfer`);
    expect(d.calls.at(-1)).toEqual({ orgId: ORG, memberId: GROUP, o: { stepUpProof: "c.sig" } });
    d.calls.pop();

    const code = await makeServiceCode(d, "OBDA1", 72, PROMPT);
    expect(code.ok && code.value.durationHours).toBe(72);
    expect(proof).toHaveBeenLastCalledWith("share:OBDA1:workshop");
    expect(d.calls[2]).toEqual({
      deviceId: "OBDA1",
      body: { durationHours: 72 },
      o: { stepUpProof: "c.sig" },
    });
  });

  it("stops before the server when the phone's gate is not passed", async () => {
    const d = deps({
      stepUp: {
        availability: async () => "ready",
        authenticate: async () => ({ ok: false, reason: "cancelled" }),
      },
    });
    expect(await addCar(d, ORG, "OBDA1", GROUP, PROMPT)).toEqual({ ok: false, error: "step_up_cancelled" });
    const offline = deps({ serverStepUp: { proof: async () => ({ ok: false, error: "network" }) } });
    expect(await makeServiceCode(offline, "OBDA1", 24, PROMPT)).toEqual({ ok: false, error: "network" });
    const noKey = deps({ serverStepUp: { proof: async () => ({ ok: false, error: "not_enrolled" }) } });
    expect(await makeServiceCode(noKey, "OBDA1", 24, PROMPT)).toEqual({ ok: false, error: "sign_in_again" });
    expect([...d.calls, ...offline.calls, ...noKey.calls]).toEqual([]);
  });

  it("maps server refusals to screen texts", async () => {
    const d = deps({
      api: {
        ...deps().api,
        addDevice: async () => {
          throw new ApiError("conflict", { status: 409, serverCode: "already_in_fleet" });
        },
      },
    });
    expect(await addCar(d, ORG, "OBDA1", null, PROMPT)).toEqual({ ok: false, error: "already_in_fleet" });
    expect(orgErrorOf(new ApiError("forbidden", { status: 403, serverCode: "role_not_allowed" }))).toBe(
      "forbidden",
    );
    expect(orgErrorOf(new ApiError("conflict", { status: 409, serverCode: "too_many_members" }))).toBe(
      "too_many",
    );
    expect(orgErrorOf(new ApiError("not_found", { status: 404 }))).toBe("not_found");
    expect(orgErrorOf(new Error("x"))).toBe("failed");
  });
});

describe("organizations API", () => {
  it("calls the organization routes and checks what comes back", async () => {
    const calls: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
    const replies = [
      json(201, INVITE),
      json(200, [CAR]),
      json(204, null),
      json(200, { links: [], tokens: [] }),
    ];
    const fetch: HttpFetch = async (url, init) => {
      calls.push({
        url,
        method: init.method,
        headers: init.headers,
        ...(init.body ? { body: init.body } : {}),
      });
      return replies.shift() ?? json(500, null);
    };
    const api = createOrgsApi(
      createApiClient({
        apiUrl: "https://api.example.mn",
        fetch,
        tokens: { getAccessToken: () => Promise.resolve(AT) },
      }),
    );
    expect(
      (
        await api.createInvite(
          ORG,
          { role: "driver" },
          { stepUpProof: `${"0".repeat(36)}.${"b".repeat(86)}` },
        )
      ).token,
    ).toBe(ORG_TOKEN);
    expect(calls[0]?.url).toBe(`https://api.example.mn/v1/orgs/${ORG}/invites`);
    expect(calls[0]?.headers["X-Obda-Step-Up"]).toBeDefined();
    const cars = await api.devices(ORG);
    expect(cars[0]?.latest?.dtcs).toEqual(["P0420"]);
    await api.removeDevice(ORG, "OBDA1");
    expect(calls[2]).toMatchObject({
      method: "DELETE",
      url: `https://api.example.mn/v1/orgs/${ORG}/devices/OBDA1`,
    });
    expect(await api.serviceAccess("OBDA1")).toEqual({ links: [], tokens: [] });
    expect(calls[3]?.url).toBe("https://api.example.mn/v1/devices/OBDA1/service-access");
  });

  it("changes a member with PATCH and the engine switch with PUT and the step-up header", async () => {
    const calls: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
    const member = {
      memberId: INVITE.inviteId,
      role: "viewer",
      groupIds: [],
      label: null,
      createdAt: 1,
      you: false,
    };
    const replies = [json(200, member), json(200, { ...CAR, engineMemberIds: [INVITE.inviteId] })];
    const fetch: HttpFetch = async (url, init) => {
      calls.push({
        url,
        method: init.method,
        headers: init.headers,
        ...(init.body ? { body: init.body } : {}),
      });
      return replies.shift() ?? json(500, null);
    };
    const api = createOrgsApi(
      createApiClient({
        apiUrl: "https://api.example.mn",
        fetch,
        tokens: { getAccessToken: () => Promise.resolve(AT) },
      }),
    );
    expect((await api.updateMember(ORG, INVITE.inviteId, { role: "viewer" })).role).toBe("viewer");
    expect(calls[0]).toMatchObject({
      method: "PATCH",
      url: `https://api.example.mn/v1/orgs/${ORG}/members/${INVITE.inviteId}`,
      body: JSON.stringify({ role: "viewer" }),
    });
    const car = await api.setEngine(
      ORG,
      "OBDA1",
      { memberId: INVITE.inviteId, allowed: true },
      { stepUpProof: `${"0".repeat(36)}.${"b".repeat(86)}` },
    );
    expect(car.engineMemberIds).toEqual([INVITE.inviteId]);
    expect(calls[1]).toMatchObject({
      method: "PUT",
      url: `https://api.example.mn/v1/orgs/${ORG}/devices/OBDA1/engine`,
    });
    expect(calls[1]?.headers["X-Obda-Step-Up"]).toBeDefined();
  });

  it("refuses a reply whose code is not an invite code", async () => {
    const fetch: HttpFetch = async () => json(201, { ...INVITE, token: "inv_x" });
    const api = createOrgsApi(
      createApiClient({
        apiUrl: "https://api.example.mn",
        fetch,
        tokens: { getAccessToken: () => Promise.resolve(AT) },
      }),
    );
    await expect(api.createInvite(ORG, { role: "driver" })).rejects.toBeInstanceOf(ApiError);
  });
});

describe("fleet location notice", () => {
  it("tells a fleet's drivers that the fleet sees their car's position; nobody in a workshop", () => {
    expect(showsFleetLocationNotice("fleet", "driver")).toBe(true);
    for (const role of ["owner", "admin", "fleet_manager", "supervisor", "mechanic", "viewer"] as const) {
      expect(showsFleetLocationNotice("fleet", role)).toBe(false);
    }
    expect(showsFleetLocationNotice("workshop", "driver")).toBe(false);
  });
});
