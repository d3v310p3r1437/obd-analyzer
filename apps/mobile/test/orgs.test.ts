import { describe, expect, it, vi } from "vitest";
import { createOrgsApi } from "../src/api/endpoints";
import { ApiError, type HttpFetch, createApiClient } from "../src/api/http";
import {
  type OrgFlowDeps,
  addCar,
  assignableGroups,
  carTitle,
  invitableRoles,
  inviteMember,
  makeServiceCode,
  managesOrg,
  orgErrorOf,
  parseCode,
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
  });

  it("names a car by its vehicle, else its device id", () => {
    expect(carTitle(CAR)).toBe("Hyundai Porter 2019");
    expect(carTitle({ ...CAR, vehicle: null })).toBe("OBDA1");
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
    expect(proof).toHaveBeenLastCalledWith(`share:${ORG}`);
    expect(d.calls[0]).toEqual({
      orgId: ORG,
      body: { role: "driver", groupIds: [GROUP], label: "Bat" },
      o: { stepUpProof: "c.sig" },
    });

    expect((await addCar(d, ORG, "OBDA1", null, PROMPT)).ok).toBe(true);
    expect(proof).toHaveBeenLastCalledWith("share:OBDA1");
    expect(d.calls[1]).toEqual({ orgId: ORG, body: { deviceId: "OBDA1" }, o: { stepUpProof: "c.sig" } });

    const code = await makeServiceCode(d, "OBDA1", 72, PROMPT);
    expect(code.ok && code.value.durationHours).toBe(72);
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
    expect([...d.calls, ...offline.calls]).toEqual([]);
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
