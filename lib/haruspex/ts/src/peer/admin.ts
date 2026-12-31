import { z } from "zod";
import { adminErrorDetails, adminErrorMessage, adminRequestSchema } from "../admin/dispatch.js";
import type { AdminDispatch } from "../admin/dispatch.js";
import { adminUserOps } from "../admin/users.js";
import { UnavailableStrongAuthorizer, type PeerKey } from "../identity/index.js";
import type { StrongAssertion, StrongAuthorizer } from "../knock/types.js";
import { FREQHOLE_ROLE_HIERARCHY, hasAtLeastRole, type FreqholeRole } from "../permissions/index.js";
import { AdminRequestExpirySchema, type AdminInvitePayload, type AdminRequestExpiry } from "./codegen/schema.js";
import type { Clock } from "./ports.js";

export type { AdminInvitePayload, AdminRequestExpiry, AdminRequestTrust } from "./codegen/schema.js";

export interface AdminResource {
  readonly kind: "app" | "hub";
  readonly id: string;
}

export type GrantableAdminRole = Exclude<FreqholeRole, "root" | "blocked">;
export type AdminMemberRole = Exclude<FreqholeRole, "root">;
export type AdminFailureReason =
  | "not_admin" | "not_implemented" | "not_found" | "invalid_role"
  | "invalid_options" | "root_protected" | "last_admin" | "strong_required" | "failed";

export class PeerAdminError extends Error {
  constructor(readonly reason: AdminFailureReason, detail: string) {
    super(detail);
    this.name = "PeerAdminError";
  }
}

export interface LocalAdminSession {
  /** the identity authenticated by the host, independent of the peer's configuration. */
  readonly identity: PeerKey;
  /** effective role from the host ACL, not from registration metadata or a request. */
  roleOf(identity: PeerKey): Promise<FreqholeRole | null>;
  /** existing dispatch, scoped to this resource and bound to the authenticated identity. */
  readonly dispatch: AdminDispatch;
  readonly strongAuthorizer?: StrongAuthorizer;
  /**
   * opt in only if this exact app's request approvals accept an absolute expiry and the host
   * enforces it on the resulting grant. absent means unsupported.
   */
  requestExpiry?(): Promise<AdminRequestExpiry>;
  /**
   * whether a relay hub run by this host holds for this app's members (`members`) or for nobody
   * (`nobody`: every put naming it is refused `policy_off`). absent means `members`.
   */
  relayHoldFor?(): Promise<"members" | "nobody">;
}

export interface LocalAdminAuthority {
  /** trusted host-owned candidates; the facade checks each against the live binding. */
  resources?(): readonly AdminResource[];
  /**
   * run at the local authority only; return undefined for an unowned resource. the host must
   * serialize this callback against other writes to the resource's ACL and admin state.
   * a remote client or a dispatch that bypasses that boundary is not an authority.
   */
  withResource<T>(
    resource: AdminResource, run: (session: LocalAdminSession) => Promise<T>,
  ): Promise<T | undefined>;
}

export interface AdminMember {
  readonly id: string;
  readonly name: string;
  readonly role: FreqholeRole;
  readonly status: "active" | "removed";
}

export interface AdminMemberListOptions {
  readonly includeRemoved?: boolean;
  readonly limit?: number;
  readonly offset?: number;
}

export type AdminRequest = Readonly<z.output<typeof adminRequestSchema>>;

export interface AdminInvite {
  readonly code: string;
  readonly role: GrantableAdminRole;
  readonly active: boolean;
  readonly expiresAt?: number; // unix milliseconds
  readonly uses?: number;
  readonly maxUses?: number;
  readonly recipient?: string;
  readonly resource?: string;
  readonly status?: "available" | "expired" | "used_up" | "revoked";
}

export interface AdminInviteOptions {
  readonly role: GrantableAdminRole;
  readonly count?: number;
  readonly wordCount?: number;
  readonly expiresHours?: number;
  readonly uses?: number;
  readonly recipient?: string;
}

type AdminResolvableRequest =
  | { readonly kind: "accept"; readonly role: GrantableAdminRole; readonly expiresAt?: number }
  | { readonly kind: "deny" };
export type AdminRequestDecision = AdminResolvableRequest | { readonly kind: "ignore" };
export interface AdminRequestFilter {
  readonly createdBefore?: number;
  readonly createdAtOrAfter?: number;
}
export type AdminRequestOutcome =
  | { readonly id: string; readonly ok: true }
  | { readonly id: string; readonly ok: false; readonly reason: AdminFailureReason };

export interface PeerAdmin {
  readonly members: {
    list(options?: AdminMemberListOptions): Promise<AdminMember[]>;
    changeRole(id: string, role: AdminMemberRole, proof?: StrongAssertion): Promise<void>;
    remove(id: string, proof?: StrongAssertion): Promise<void>;
    restore(id: string, proof?: StrongAssertion): Promise<void>;
  };
  readonly requests: {
    list(includeResolved?: boolean): Promise<AdminRequest[]>;
    decide(id: string, decision: AdminRequestDecision, proof?: StrongAssertion): Promise<void>;
    decideAll(filter: AdminRequestFilter, decision: AdminResolvableRequest): Promise<AdminRequestOutcome[]>;
    /** the exact app's live capability, not a grant; only `"absolute"` confirms enforced `expiresAt`. */
    expiry(): Promise<AdminRequestExpiry>;
  };
  readonly invites: {
    list(activeOnly?: boolean): Promise<AdminInvite[]>;
    generate(options: AdminInviteOptions, proof?: StrongAssertion): Promise<string[]>;
    revoke(code: string, proof?: StrongAssertion): Promise<void>;
    changeRole(code: string, role: GrantableAdminRole, proof?: StrongAssertion): Promise<void>;
    shareText(code: string): Promise<string>;
    payload(code: string): Promise<AdminInvitePayload>;
  };
}

type PeerAdminApi = (resource: AdminResource) => Promise<PeerAdmin>;
type UserOps = ReturnType<typeof adminUserOps>;
const unavailableStrong = new UnavailableStrongAuthorizer();
const notAdmin = () => new PeerAdminError("not_admin", "admin role required on this local resource");
const reject = (reason: AdminFailureReason, detail: string): never => { throw new PeerAdminError(reason, detail); };
const knownRole = (role: unknown): role is FreqholeRole =>
  typeof role === "string" && Object.hasOwn(FREQHOLE_ROLE_HIERARCHY, role);
const grantable = (role: unknown): role is GrantableAdminRole =>
  role === "viewer" || role === "member" || role === "admin";
const checkRole = (role: unknown) => {
  if (!grantable(role)) reject("invalid_role", "only viewer, member or admin can be granted");
};
const proofText = (assertion?: StrongAssertion) =>
  typeof assertion?.proof === "string" ? assertion.proof : undefined;
const strongRole = (role: FreqholeRole) => hasAtLeastRole(FREQHOLE_ROLE_HIERARCHY, role, "admin");
const invalidUInt = (value: number | undefined, min: number, max = 0xffffffff) =>
  value !== undefined && (!Number.isInteger(value) || value < min || value > max);

function dispatchError(error: unknown): PeerAdminError {
  if (error instanceof PeerAdminError) return error;
  const code = adminErrorDetails(error)[0]?.error_type;
  switch (code) {
    case "forbidden": return notAdmin();
    case "account_not_found": case "knock_not_found": case "knock_already_processed":
      return new PeerAdminError("not_found", adminErrorMessage(error));
    case "not_admin": case "last_admin": case "strong_required": case "not_found": case "root_protected":
    case "not_implemented": case "invalid_role": case "invalid_options":
      return new PeerAdminError(code, adminErrorMessage(error));
    default:
      return new PeerAdminError("failed", adminErrorMessage(error));
  }
}

export function bindPeerAdmin(actor: PeerKey, clock: Clock, authority?: LocalAdminAuthority) {
  const admin: PeerAdminApi = async (input) => {
    const { kind, id } = input ?? {};
    if (!authority || (kind !== "app" && kind !== "hub") || typeof id !== "string" || id.length === 0) throw notAdmin();
    const resource: AdminResource = Object.freeze({ kind, id });
    const sessionRole = async (session: LocalAdminSession): Promise<FreqholeRole> => {
      if (session.identity !== actor) throw notAdmin();
      const role = await session.roleOf(actor);
      if (!knownRole(role) || !strongRole(role)) throw notAdmin();
      return role;
    };
    const authorized = async <T>(work: (session: LocalAdminSession, role: FreqholeRole, ops: UserOps) => Promise<T>) => {
      try {
        const result = await authority.withResource(resource, async (session) => {
          const role = await sessionRole(session);
          return { value: await work(session, role, adminUserOps(session.dispatch, kind === "app" ? "resource_members" : "users")) };
        });
        if (result === undefined) throw notAdmin();
        return result.value;
      } catch (error) {
        throw dispatchError(error);
      }
    };
    await authorized(async () => undefined);

    async function strong(
      session: LocalAdminSession, role: FreqholeRole, operation: readonly unknown[], proof?: string,
    ) {
      const bound = JSON.stringify(["peer.admin", resource.kind, resource.id, ...operation]);
      const result = await (session.strongAuthorizer ?? unavailableStrong).requireStrong(
        { nodeId: actor, role }, bound, proof === undefined ? undefined : { proof },
      );
      if (!proof || !result.ok || result.value.operation !== bound) {
        reject("strong_required", "operation requires strong authorization");
      }
    }

    const memberMutation = (
      action: "change-role" | "remove" | "restore", target: string, next?: AdminMemberRole, proof?: string,
    ) => authorized(async (session, role, ops) => {
      if (action === "change-role" && next !== "blocked") checkRole(next);
      const account = await ops.getUser(target);
      if (account.id !== target || !knownRole(account.role)) return reject("not_found", "member not found");
      if (account.role === "root") return reject("root_protected", "root is structural");
      const active = account.deleted_at == null;
      if (action === "change-role" && !active) return reject("not_found", "active member not found");
      if ((action === "remove" && !active) || (action === "restore" && active) ||
          (action === "change-role" && next === account.role)) return;
      if (account.role === "admin" && active && (action === "remove" || action === "change-role")) {
        const others = await ops.listUsers({ role: "admin", limit: 2 });
        if (!others.some((entry) => entry.id !== target && entry.role === "admin" && entry.deleted_at == null)) {
          return reject("last_admin", "cannot remove or demote the last active admin");
        }
      }
      if (account.role === "admin" || next === "admin") {
        await strong(session, role, ["member", action, target, next], proof);
      }
      if (action === "remove") await ops.deleteUser(target);
      else if (action === "restore") await ops.restoreUser(target);
      else if (next !== undefined) await ops.updateRole(target, next);
    });

    function checkDecision(decision: AdminRequestDecision) {
      if (decision.kind === "accept") {
        checkRole(decision.role);
        if (decision.expiresAt !== undefined) {
          if (resource.kind === "hub") reject("not_implemented", "expiring hub grants are unavailable");
          if (!Number.isSafeInteger(decision.expiresAt) ||
              Math.floor(decision.expiresAt / 1000) <= Math.floor(clock.now() / 1000) || decision.role === "admin") {
            reject("invalid_options", "invalid grant expiry");
          }
        }
      } else if (decision.kind !== "deny" && decision.kind !== "ignore") {
        reject("invalid_options", "invalid request decision");
      }
    }
    const pendingDecision = async (
      session: LocalAdminSession, role: FreqholeRole, requestId: string, decision: AdminRequestDecision, proof?: string,
    ) => {
      checkDecision(decision);
      if (decision.kind === "accept" && decision.role === "admin") {
        await strong(session, role, ["request", "accept", requestId, decision.role, decision.expiresAt], proof);
      }
      if (resource.kind === "app") {
        await session.dispatch.dispatchOrThrow("resource_knocks_decide", { knock_id: requestId, decision });
      } else if (decision.kind === "ignore") {
        await session.dispatch.dispatchOrThrow("knocks_ignore", { knock_id: requestId });
      } else if (decision.kind === "accept") {
        await session.dispatch.dispatchOrThrow("knocks_accept", { knock_id: requestId, role: decision.role });
      } else {
        await session.dispatch.dispatchOrThrow("knocks_reject", { knock_id: requestId });
      }
    };
    const listRequests = async (
      session: LocalAdminSession, ops: UserOps, includeResolved = false,
    ): Promise<AdminRequest[]> => {
      const rows = resource.kind === "app"
        ? z.array(adminRequestSchema).parse(await session.dispatch.dispatchOrThrow("resource_knocks_list", { includeResolved }))
        : (await ops.listKnocks(includeResolved)).map((row) => ({
          id: row.id, name: row.username, message: row.message, status: row.status, createdAt: row.created_at * 1000,
        }));
      return rows.filter((row) => includeResolved || row.status === "pending");
    };
    const checkHubInvites = () => {
      if (resource.kind !== "hub") reject("not_implemented", "app invitation administration is unavailable");
    };
    const listInvites = async (ops: UserOps, activeOnly = false): Promise<AdminInvite[]> => {
      checkHubInvites();
      const rows = await ops.listInvites(activeOnly);
      const now = Math.floor(clock.now() / 1000);
      return rows.flatMap((row) => {
        // the account API doesn't expose quota. only unredeemed codes are shareable.
        const active = row.is_active && row.used_at == null && (row.expires_at == null || now <= row.expires_at);
        return row.code_type === "invite" && grantable(row.grants_role) && (!activeOnly || active)
          ? [{ code: row.code, role: row.grants_role, active, expiresAt: row.expires_at == null ? undefined : row.expires_at * 1000 }]
          : [];
      });
    };
    const findInvite = async (ops: UserOps, code: string, activeOnly = false) =>
      (await listInvites(ops, activeOnly)).find((row) => row.code === code) ?? reject("not_found", "invite not found");

    return {
      members: {
        list: ({ includeRemoved = false, limit, offset } = {}) => authorized(async (_session, _role, ops) => {
          if (invalidUInt(limit, 1) || invalidUInt(offset, 0)) return reject("invalid_options", "invalid member page");
          return (await ops.listUsers({ includeDeleted: includeRemoved, limit, offset })).flatMap((row) =>
            knownRole(row.role) && (includeRemoved || row.deleted_at == null)
              ? [{ id: row.id, name: row.username, role: row.role, status: row.deleted_at == null ? "active" : "removed" }]
              : []);
        }),
        changeRole: (target, next, proof) => memberMutation("change-role", target, next, proofText(proof)),
        remove: (target, proof) => memberMutation("remove", target, undefined, proofText(proof)),
        restore: (target, proof) => memberMutation("restore", target, undefined, proofText(proof)),
      },
      requests: {
        list: (includeResolved) => authorized((session, _role, ops) => listRequests(session, ops, includeResolved)),
        decide(target, decision, assertion) {
          const input = { ...decision };
          const proof = proofText(assertion);
          return authorized(async (session, role, ops) => {
            checkDecision(input);
            if (!(await listRequests(session, ops)).some((row) => row.id === target)) {
              return reject("not_found", "pending resource request not found");
            }
            await pendingDecision(session, role, target, input, proof);
          });
        },
        decideAll({ createdBefore, createdAtOrAfter }, decision) {
          const input = { ...decision };
          return authorized(async (session, _role, ops) => {
            checkDecision(input);
            if (input.kind === "accept" && input.role === "admin") {
              return reject("strong_required", "admin requests require individual authorization");
            }
            if ([createdBefore, createdAtOrAfter].some((value) => value !== undefined && !Number.isFinite(value))) {
              return reject("invalid_options", "invalid request time filter");
            }
            const outcomes: AdminRequestOutcome[] = [];
            for (const { id, createdAt } of await listRequests(session, ops)) {
              if ((createdBefore !== undefined && createdAt >= createdBefore) ||
                (createdAtOrAfter !== undefined && createdAt < createdAtOrAfter)) continue;
              try {
                await pendingDecision(session, await sessionRole(session), id, input);
                outcomes.push({ id, ok: true });
              } catch (error) {
                outcomes.push({ id, ok: false, reason: dispatchError(error).reason });
              }
            }
            return outcomes;
          });
        },
        expiry: () => authorized(async (session) => resource.kind === "app" && session.requestExpiry
          ? AdminRequestExpirySchema.parse(await session.requestExpiry())
          : reject("not_implemented", "this resource does not enforce request expiry")),
      },
      invites: {
        list: (activeOnly) => authorized((_session, _role, ops) => listInvites(ops, activeOnly)),
        generate({ role: next, count, wordCount, expiresHours, uses, recipient }, assertion) {
          const proof = proofText(assertion);
          return authorized(async (session, role, ops) => {
            checkHubInvites();
            checkRole(next);
            if (uses !== undefined || recipient !== undefined ||
                invalidUInt(count, 1, 100) || invalidUInt(wordCount, 1, 16) || invalidUInt(expiresHours, 1)) {
              return reject("invalid_options", "invite options exceed the local generation bounds");
            }
            if (next === "admin") await strong(session, role, ["invite", "generate", next, count, wordCount, expiresHours], proof);
            return ops.generateInvites({ role: next, count, wordCount, expiresHours });
          });
        },
        revoke: (code, assertion) => authorized(async (session, role, ops) => {
          const row = await findInvite(ops, code);
          if (row.role === "admin") await strong(session, role, ["invite", "revoke", code], proofText(assertion));
          await ops.revokeInvite(code);
        }),
        changeRole(code, next, assertion) {
          const proof = proofText(assertion);
          return authorized(async (session, role, ops) => {
            checkHubInvites();
            checkRole(next);
            const current = await findInvite(ops, code, true);
            if (current.role === next) return;
            if (next === "admin" || current.role === "admin") await strong(session, role, ["invite", "change-role", code, next], proof);
            await ops.updateInviteRole(code, next);
          });
        },
        shareText: (code) => authorized(async (_session, _role, ops) => {
          return (await findInvite(ops, code, true)).code;
        }),
        payload: () => authorized(async () =>
          reject("not_implemented", "app invite link data is unavailable")),
      },
    };
  };
  return {
    admin,
    async administeredResources(): Promise<AdminResource[]> {
      const administered: AdminResource[] = [];
      for (const { kind, id } of authority?.resources?.() ?? []) {
        if (administered.some((resource) => resource.kind === kind && resource.id === id)) continue;
        try {
          await admin({ kind, id });
          administered.push({ kind, id });
        } catch (error) {
          if (!(error instanceof PeerAdminError) || error.reason !== "not_admin") throw error;
        }
      }
      return administered;
    },
  };
}
