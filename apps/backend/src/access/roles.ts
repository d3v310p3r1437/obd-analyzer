import type { CommandCode } from "@obda/protocol";

/**
 * The role catalogue of docs/specs/access-control.md: every role of the three role models (family, fleet,
 * workshop) and the platform's own staff, with what each may do. Only the family model is built
 * (`AccessPolicy.model`); the other roles are here so the matrix is one table that the fleet and workshop
 * work extends instead of rewriting, and so tests can hold the code to the table.
 *
 * Two layers decide a request: the role (what) and the scope (which car, until when). A car-level share
 * (`AccessGrantRecord`) gives one person a role on one device for one ownership period (binding).
 */

export const ROLES = [
  "super_admin",
  "owner",
  "admin",
  "fleet_manager",
  "supervisor",
  "mechanic",
  "driver",
  "viewer",
  "guest",
] as const;
export type Role = (typeof ROLES)[number];

/** Roles an owner can give someone on one car in the family model. */
export const SHARE_ROLES = ["driver", "viewer", "guest"] as const;
export type ShareRole = (typeof SHARE_ROLES)[number];

export type RoleTier = "platform" | "organization" | "vehicle";

export const ROLE_TIER: Record<Role, RoleTier> = {
  super_admin: "platform",
  owner: "organization",
  admin: "organization",
  fleet_manager: "organization",
  supervisor: "organization",
  mechanic: "organization",
  driver: "vehicle",
  viewer: "vehicle",
  guest: "vehicle",
};

export const PERMISSIONS = [
  "diagnostics.read",
  "live_data.read",
  "dtc.clear",
  "reports.read",
  "reports.share",
  "location.read",
  "alerts.configure",
  "devices.manage",
  "remote.status",
  "remote.body",
  "remote.engine",
  "access.share",
  "users.invite",
  "billing.manage",
  "audit.read",
  "kb.manage",
  "firmware.release",
  "account.transfer",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

/** `full`: allowed. `scoped`: allowed within the role's scope or condition (see the spec). */
export type Grant = "full" | "scoped";

/**
 * The role × permission matrix of the roles research (docs/specs/access-control.md §3). A permission that
 * is absent is denied. `remote.engine` is `scoped` for drivers and fleet managers: only when the owner
 * turned it on for that person and car.
 */
export const MATRIX: Record<Role, Partial<Record<Permission, Grant>>> = {
  super_admin: {
    "devices.manage": "scoped",
    "users.invite": "scoped",
    "billing.manage": "scoped",
    "audit.read": "scoped",
    "kb.manage": "full",
    "firmware.release": "scoped",
  },
  owner: {
    "diagnostics.read": "full",
    "live_data.read": "full",
    "dtc.clear": "full",
    "reports.read": "full",
    "reports.share": "full",
    "location.read": "full",
    "alerts.configure": "full",
    "devices.manage": "full",
    "remote.status": "full",
    "remote.body": "full",
    "remote.engine": "full",
    "access.share": "full",
    "users.invite": "full",
    "billing.manage": "full",
    "audit.read": "full",
    "account.transfer": "full",
  },
  admin: {
    "diagnostics.read": "full",
    "live_data.read": "full",
    "reports.read": "full",
    "reports.share": "full",
    "location.read": "full",
    "alerts.configure": "full",
    "devices.manage": "full",
    "remote.status": "scoped",
    "remote.body": "scoped",
    "access.share": "full",
    "users.invite": "full",
    "billing.manage": "scoped",
    "audit.read": "full",
  },
  fleet_manager: {
    "diagnostics.read": "scoped",
    "live_data.read": "scoped",
    "reports.read": "scoped",
    "reports.share": "scoped",
    "location.read": "scoped",
    "alerts.configure": "scoped",
    "devices.manage": "scoped",
    "remote.status": "scoped",
    "remote.body": "scoped",
    "remote.engine": "scoped",
    "access.share": "scoped",
    "users.invite": "scoped",
    "audit.read": "scoped",
  },
  supervisor: {
    "diagnostics.read": "scoped",
    "live_data.read": "scoped",
    "reports.read": "scoped",
    "location.read": "scoped",
    "alerts.configure": "scoped",
    "remote.status": "scoped",
  },
  mechanic: {
    "diagnostics.read": "scoped",
    "live_data.read": "scoped",
    "dtc.clear": "scoped",
    "reports.read": "scoped",
    "reports.share": "scoped",
    "kb.manage": "scoped",
  },
  driver: {
    "diagnostics.read": "scoped",
    "live_data.read": "scoped",
    "reports.read": "scoped",
    "location.read": "scoped",
    "remote.status": "scoped",
    "remote.body": "scoped",
    "remote.engine": "scoped",
  },
  viewer: {
    "diagnostics.read": "scoped",
    "reports.read": "scoped",
    "location.read": "scoped",
    "remote.status": "scoped",
  },
  guest: {
    "location.read": "scoped",
    "remote.status": "scoped",
    "remote.body": "scoped",
  },
};

export function roleAllows(role: Role, permission: Permission): boolean {
  return MATRIX[role][permission] !== undefined;
}

/** The permission a remote command needs (command-protocol §1 whitelist). */
export const COMMAND_PERMISSION: Record<CommandCode, Permission> = {
  STATUS: "remote.status",
  LOCATE: "remote.status",
  LOCK: "remote.body",
  UNLOCK: "remote.body",
  MIRROR_FOLD: "remote.body",
  MIRROR_UNFOLD: "remote.body",
  ENGINE_START: "remote.engine",
  ENGINE_STOP: "remote.engine",
};

/** The three key roles the device knows (command-protocol §9, firmware OBDA_ROLE_*). */
export type KidRole = "viewer" | "driver" | "owner";

/**
 * The device key role for a share. The device has no "driver with engine" role, so a share with engine
 * start gets `owner` on the device; everything that `owner` means beyond commands (unbind, sharing) is the
 * server's and stays with the real owner.
 */
export function kidRoleForShare(role: ShareRole, engineAllowed: boolean): KidRole {
  if (role === "viewer") return "viewer";
  return engineAllowed && role === "driver" ? "owner" : "driver";
}

// --- organizations: fleet and workshop (docs/specs/access-control.md §6) ------------------------------------

export const ORG_KINDS = ["fleet", "workshop"] as const;
export type OrgKind = (typeof ORG_KINDS)[number];

/** Roles a member of an organization can hold. `owner` here is the organization's owner, not a car's. */
export const ORG_ROLES = [
  "owner",
  "admin",
  "fleet_manager",
  "supervisor",
  "mechanic",
  "driver",
  "viewer",
] as const;
export type OrgRole = (typeof ORG_ROLES)[number];

/** The roles each kind of organization uses (research: model B fleet, model C workshop). */
export const ORG_KIND_ROLES: Record<OrgKind, readonly OrgRole[]> = {
  fleet: ORG_ROLES,
  workshop: ["owner", "admin", "mechanic"],
};

/**
 * Who may invite, change or remove whom. Nobody hands out more than they hold: an admin cannot make admins
 * or owners, a fleet manager only drivers and viewers of their own groups. Everyone else invites no one.
 */
export const ORG_ASSIGNABLE: Record<OrgRole, readonly OrgRole[]> = {
  owner: ["admin", "fleet_manager", "supervisor", "mechanic", "driver", "viewer"],
  admin: ["fleet_manager", "supervisor", "mechanic", "driver", "viewer"],
  fleet_manager: ["driver", "viewer"],
  supervisor: [],
  mechanic: [],
  driver: [],
  viewer: [],
};

/** Organization roles that see every car of the organization (others: only their groups). */
export const ORG_SEES_ALL: ReadonlySet<OrgRole> = new Set(["owner", "admin"]);

/**
 * The matrix row an organization role's car permissions come from. The organization's owner is not the
 * car's owner: for cars they act like an admin, and remote engine start needs the car owner's switch for
 * them like for anyone else.
 */
export function orgMatrixRole(role: OrgRole): Role {
  return role === "owner" ? "admin" : role;
}

/** The device key role of an organization member on one car; null when the role sends no remote command. */
export function kidRoleForOrg(role: OrgRole, engineAllowed: boolean): KidRole | null {
  const r = orgMatrixRole(role);
  if (engineAllowed && roleAllows(r, "remote.engine")) return "owner";
  if (roleAllows(r, "remote.body")) return "driver";
  if (roleAllows(r, "remote.status")) return "viewer";
  return null;
}
