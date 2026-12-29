import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { AdminInviteInfo, AdminUserSummary } from "../admin/users.js";
import type { KnockRow } from "../admin/knocks.js";
import type { FreqholeRole } from "../permissions/index.js";
import type { StrongAuthorizer } from "../knock/types.js";
import { castKey } from "../testing/peer/cast.js";
import { buildAddressWorld, countingTransport } from "../testing/peer/world.js";
import { PeerAdminError, type AdminRequest, type AdminRequestDecision, type AdminResource, type LocalAdminAuthority } from "./admin.js";

interface Fixture {
  resource: AdminResource;
  appResource?: AdminResource;
  app?: { resource: AdminResource; now: number; expiresAt: number; requests: NonNullable<Fixture["requests"]> };
  members: { id: string; role: FreqholeRole }[];
  requests?: Pick<AdminRequest, "id" | "status" | "createdAt">[];
  invites?: { code: string; type: string; role?: FreqholeRole; expiresAt?: number }[];
}

function fixture<T>(name: string): Fixture & { expected: T } {
  return JSON.parse(readFileSync(new URL(`../../../rust/fixtures/scenarios/admin/${name}.json`, import.meta.url), "utf8"));
}

const names = ["agnes", "nancy", "sluggo", "fritzi", "butch"] as const;
function setup(seed: Fixture, strongAuthorizer?: StrongAuthorizer) {
  const accounts = new Map<string, AdminUserSummary>(seed.members.map(({ id, role }) =>
    [id, { id, username: id, role, created_at: 0, updated_at: 0, haruspex_user_id: "not-in-public-projection" }]));
  const knocks = new Map<string, KnockRow>(seed.requests?.map(({ id, status, createdAt }) =>
    [id, { id, username: id, status, created_at: createdAt / 1000, node_id: "private-device", message: "hello" }]));
  const invites = new Map<string, AdminInviteInfo>(seed.invites?.map(({ code, type, role, expiresAt }) =>
    [code, { code, code_type: type, grants_role: role ?? "member", created_at: 0, is_active: true,
      expires_at: expiresAt === undefined ? undefined : expiresAt / 1000 }]));
  const dispatchOrThrow = vi.fn(async (command: string, args?: unknown) => {
    const { user_id, role, include_deleted, limit, offset, knock_id, code } = (args ?? {}) as Record<string, string>;
    switch (command) {
      case "resource_members_list":
      case "users_list":
        return [...accounts.values()].filter((row) => (include_deleted || row.deleted_at == null) && (!role || row.role === role))
          .slice(Number(offset) || 0, limit ? (Number(offset) || 0) + Number(limit) : undefined);
      case "resource_members_get": case "users_get": return accounts.get(user_id);
      case "resource_members_update_role": case "users_update_role": accounts.get(user_id)!.role = role; return;
      case "resource_members_delete": case "users_delete": accounts.get(user_id)!.deleted_at = 1; return;
      case "resource_members_restore": case "users_restore": accounts.get(user_id)!.deleted_at = null; return;
      case "knocks_list": return [...knocks.values()].filter((row) => row.status === "pending");
      case "knocks_list_all": return [...knocks.values()];
      case "knocks_accept": knocks.get(knock_id)!.status = "accepted"; return;
      case "knocks_reject": knocks.get(knock_id)!.status = "rejected"; return;
      case "knocks_ignore": throw new PeerAdminError("not_implemented", "no persistent suppression in this hub adapter");
      case "resource_knocks_list":
        return [...knocks.values()].map((row) => ({
          id: row.id, name: row.username, message: row.message, status: row.status, createdAt: row.created_at * 1000,
        }));
      case "resource_knocks_decide": {
        const { decision } = args as { decision: AdminRequestDecision };
        if (decision.kind === "ignore") knocks.delete(knock_id);
        else knocks.get(knock_id)!.status = decision.kind === "accept" ? "accepted" : "rejected";
        return;
      }
      case "invites_list": return [...invites.values()];
      case "invites_generate": return { codes: [{ code: "cobweb-key" }] };
      case "invites_update_role": invites.get(code)!.grants_role = role; return;
      case "invites_revoke": invites.get(code)!.is_active = false; return;
      default: throw new Error(`unexpected dispatch: ${command}`);
    }
  });
  let tail: Promise<unknown> = Promise.resolve();
  const dials: string[] = [];
  const world = buildAddressWorld(names, (transport) => countingTransport(transport, dials), undefined, (name) => {
    if (name === "butch") return {};
    const adminAuthority: LocalAdminAuthority = {
      resources: () => [seed.resource, { ...seed.resource, id: "other" }, seed.resource],
      async withResource(resource, run) {
        if (resource.id !== seed.resource.id || resource.kind !== seed.resource.kind) return undefined;
        const next = tail.then(() => run({
          // sluggo's facade is intentionally bound to a different authenticated session.
          identity: castKey(name === "sluggo" ? "agnes" : name),
          async roleOf(identity) {
            // the mis-bound session answers for its own admin identity; only the facade's identity check refuses it.
            const member = name === "sluggo" ? "agnes" : names.find((candidate) => castKey(candidate) === identity);
            const row = member && accounts.get(member);
            return row && row.deleted_at == null ? row.role as FreqholeRole : null;
          },
          dispatch: { dispatchOrThrow },
          strongAuthorizer,
        }));
        tail = next.catch(() => undefined);
        return next;
      },
    };
    return { adminAuthority };
  });
  return { ...world, dispatchOrThrow, dials, accounts };
}

describe("shared local administration fixtures", () => {
  it("rechecks the authenticated identity and protects root and the last admin", async () => {
    const seed = fixture<Record<"outsider" | "forgedProof" | "replayedProof" | "memberOnlyRole" | "rootChange" | "rootRemoval" | "retainedHandle" | "finalAdminRemoval", string>>(
      "member-authority",
    );
    const { peers, dispatchOrThrow, dials } = setup(seed, {
      async requireStrong(actor, operation, assertion) {
        const signed = JSON.stringify(["peer.admin", "hub", "host", "member", "remove", "nancy", null]);
        return { ok: true, value: { operation: actor.nodeId === castKey("agnes") && assertion?.proof === signed ? signed : "wrong", proof: "test" } };
      },
    });
    try {
      const { resource, expected } = seed;
      await expect(peers.sluggo.admin(resource)).rejects.toMatchObject({ reason: expected.outsider });
      await expect(peers.fritzi.admin(resource)).rejects.toMatchObject({ reason: expected.outsider });
      await expect(peers.butch.admin(resource)).rejects.toMatchObject({ reason: expected.outsider });
      await expect(peers.agnes.admin({ ...resource, id: "other" })).rejects.toMatchObject({ reason: expected.outsider });
      await expect(peers.agnes.administeredResources()).resolves.toEqual([resource]);
      await expect(peers.sluggo.administeredResources()).resolves.toEqual([]);
      expect(dispatchOrThrow).not.toHaveBeenCalled();
      const agnes = await peers.agnes.admin(resource);
      const nancy = await peers.nancy.admin(resource);
      await expect(agnes.members.remove("nancy", { proof: "forged" })).rejects.toMatchObject({ reason: expected.forgedProof });
      await expect(agnes.members.changeRole("nancy", "viewer", {
        proof: '["peer.admin","hub","host","member","remove","nancy",null]',
      })).rejects.toMatchObject({ reason: expected.replayedProof });
      await agnes.members.changeRole("sluggo", "blocked");
      expect(await agnes.members.list()).toContainEqual({
        id: "sluggo", name: "sluggo", role: expected.memberOnlyRole, status: "active",
      });

      await expect(agnes.invites.generate({ role: "blocked" as never }))
        .rejects.toMatchObject({ reason: "invalid_role" });
      // malformed JavaScript callers cannot offer root either.
      await expect(agnes.members.changeRole("sluggo", "root" as never)).rejects.toMatchObject({ reason: expected.rootChange });
      await expect(agnes.members.remove("root")).rejects.toMatchObject({ reason: expected.rootRemoval });
      await agnes.members.changeRole("sluggo", "viewer");
      await agnes.members.remove("sluggo");
      await agnes.members.restore("sluggo");
      await Promise.all([
        agnes.members.remove("nancy", { proof: '["peer.admin","hub","host","member","remove","nancy",null]' }),
        expect(agnes.members.changeRole("agnes", "member")).rejects.toMatchObject({ reason: expected.finalAdminRemoval }),
      ]);
      await expect(nancy.members.list()).rejects.toMatchObject({ reason: expected.retainedHandle });
      await expect(agnes.members.remove("agnes")).rejects.toMatchObject({ reason: expected.finalAdminRemoval });
      expect(await agnes.members.list({ includeRemoved: true, limit: 1, offset: 1 }))
        .toEqual([{ id: "nancy", name: "nancy", role: "admin", status: "removed" }]);
      expect(await agnes.members.list()).toContainEqual({ id: "sluggo", name: "sluggo", role: "viewer", status: "active" });
      expect(dials).toEqual([]);
    } finally {
      await Promise.all(Object.values(peers).map((peer) => peer.close()));
    }
  });

  it("keeps only one admin when two step down on the same app", async () => {
    const seed = fixture<{ finalAdminRemoval: string }>("member-authority");
    const resource = seed.appResource!;
    const { peers, dispatchOrThrow } = setup({ ...seed, resource }, {
      async requireStrong(actor, operation, assertion) {
        const who = actor.nodeId === castKey("agnes") ? "agnes" : "nancy";
        const signed = JSON.stringify(["peer.admin", resource.kind, resource.id, "member", "change-role", who, "member"]);
        return operation === signed && assertion?.proof === who
          ? { ok: true, value: { operation, proof: who } }
          : { ok: false, error: { kind: "invalid-proof" } };
      },
    });
    try {
      const [a, b] = await Promise.all([peers.agnes.admin(resource), peers.nancy.admin(resource)]);
      const results = await Promise.allSettled([
        a.members.changeRole("agnes", "member", { proof: "agnes" }),
        b.members.changeRole("nancy", "member", { proof: "nancy" }),
      ]);
      expect(results.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
      expect(results[1]).toMatchObject({ reason: { reason: seed.expected.finalAdminRemoval } });
      await expect(a.members.list()).rejects.toMatchObject({ reason: "not_admin" });
      expect((await b.members.list()).filter(({ role }) => role === "admin").map(({ id }) => id)).toEqual(["nancy"]);
      expect(dispatchOrThrow.mock.calls.every(([method]) => method.startsWith("resource_members_"))).toBe(true);
    } finally {
      await Promise.all(Object.values(peers).map((peer) => peer.close()));
    }
  });

  it("keeps app acceptance and ignore out of hub registration", async () => {
    const seed = fixture<unknown>("requests-and-invites");
    const { resource, now, expiresAt, requests } = seed.app!;
    const { peers, clock, dispatchOrThrow } = setup({ ...seed, resource, requests });
    try {
      const admin = await peers.agnes.admin(resource);
      for (const call of [
        () => admin.invites.list(), () => admin.invites.generate({ role: "viewer", uses: 3 }),
        () => admin.invites.changeRole("code", "viewer"), () => admin.invites.revoke("code"),
        () => admin.invites.shareText("code"), () => admin.invites.payload("code"),
      ]) {
        await expect(call()).rejects.toMatchObject({ reason: "not_implemented" });
      }
      await expect(admin.requests.decide("candidate", { kind: "accept", role: "viewer", expiresAt: 0 }))
        .rejects.toMatchObject({ reason: "invalid_options" });
      const decision = { kind: "accept", role: "viewer", expiresAt: clock.now() + expiresAt - now } as const;
      await admin.requests.decide("candidate", decision);
      await admin.requests.decide("ignore", { kind: "ignore" });
      expect(dispatchOrThrow).toHaveBeenCalledWith("resource_knocks_decide", { knock_id: "candidate", decision });
      expect(dispatchOrThrow.mock.calls.every(([method]) => method.startsWith("resource_knocks_"))).toBe(true);
      expect(await admin.requests.list(true)).toEqual([
        { id: "candidate", name: "candidate", message: "hello", status: "accepted", createdAt: 1000 },
      ]);
    } finally {
      await Promise.all(Object.values(peers).map((peer) => peer.close()));
    }
  });

  it("rechecks authority between filtered app decisions", async () => {
    const seed = fixture<unknown>("requests-and-invites");
    const { resource, requests } = seed.app!;
    const { peers, dispatchOrThrow, accounts } = setup({
      ...seed, resource, requests, members: [...seed.members, { id: "nancy", role: "admin" }],
    });
    try {
      const admin = await peers.agnes.admin(resource);
      const dispatch = dispatchOrThrow.getMockImplementation()!;
      await dispatchOrThrow.withImplementation(async (method, args) => {
        const result = await dispatch(method, args);
        if (method === "resource_knocks_decide") accounts.get("agnes")!.role = "viewer";
        return result;
      }, async () => {
        expect(await admin.requests.decideAll({}, { kind: "deny" })).toEqual([
          { id: "candidate", ok: true },
          { id: "ignore", ok: false, reason: "not_admin" },
        ]);
      });
      expect((await (await peers.nancy.admin(resource)).requests.list()).map(({ id }) => id)).toEqual(["ignore"]);
    } finally {
      await Promise.all(Object.values(peers).map((peer) => peer.close()));
    }
  });

  it("uses scoped account requests and ordinary invites, not devices or unimplemented grants", async () => {
    const seed = fixture<{
      bulkBefore: number; bulkRequests: string[]; visibleInvites: string[]; activeInvites: string[];
      persistentIgnore: string; grantExpiry: string; adminInvite: string;
    }>("requests-and-invites");
    const { peers, dispatchOrThrow } = setup(seed);
    try {
      const { resource, expected } = seed;
      const admin = await peers.agnes.admin(resource);
      expect(await admin.requests.list()).toContainEqual({
        id: "candidate", name: "candidate", message: "hello", status: "pending", createdAt: 1000,
      });
      await expect(admin.requests.decide("candidate", { kind: "ignore" })).rejects.toMatchObject({ reason: expected.persistentIgnore });
      await expect(admin.requests.decide("candidate", { kind: "accept", role: "member", expiresAt: 5000 }))
        .rejects.toMatchObject({ reason: expected.grantExpiry });
      expect(await admin.requests.decideAll({ createdBefore: expected.bulkBefore }, { kind: "deny" }))
        .toEqual(expected.bulkRequests.map((id) => ({ id, ok: true })));
      expect((await admin.requests.list()).map(({ id }) => id)).toEqual(["later"]);
      await admin.requests.decide("later", { kind: "accept", role: "viewer" });
      expect(dispatchOrThrow).toHaveBeenCalledWith("knocks_accept", { knock_id: "later", role: "viewer" });

      expect((await admin.invites.list()).map(({ code }) => code)).toEqual(expected.visibleInvites);
      expect((await admin.invites.list(true)).map(({ code }) => code)).toEqual(expected.activeInvites);
      for (const code of ["private-account-link", "already-expired"]) {
        await expect(admin.invites.shareText(code)).rejects.toMatchObject({ reason: "not_found" });
      }
      await expect(admin.invites.revoke("private-account-link")).rejects.toMatchObject({ reason: "not_found" });
      await expect(admin.invites.revoke("privileged-invite")).rejects.toMatchObject({ reason: expected.adminInvite });
      await expect(admin.invites.changeRole("privileged-invite", "viewer")).rejects.toMatchObject({ reason: expected.adminInvite });
      await expect(admin.invites.generate({ role: "admin" }, { proof: "unchecked" }))
        .rejects.toMatchObject({ reason: expected.adminInvite });
      await expect(admin.invites.generate({ role: "viewer", count: 0xffffffff }))
        .rejects.toMatchObject({ reason: "invalid_options" });
      await expect(admin.invites.generate({ role: "member", expiresHours: 4, count: 1, wordCount: 2 })).resolves.toEqual(["cobweb-key"]);
      expect(dispatchOrThrow).toHaveBeenCalledWith("invites_generate", { role: "member", expires_hours: 4, count: 1, word_count: 2 });
      const code = expected.activeInvites[0]!;
      await expect(admin.invites.shareText(code)).resolves.toBe(code);
      await admin.invites.changeRole(code, "viewer");
      await admin.invites.revoke(code);
      await expect(admin.invites.shareText(code)).rejects.toMatchObject({ reason: "not_found" });
      expect(dispatchOrThrow.mock.calls.filter(([name]) => name === "knocks_accept" || name === "knocks_reject")).toHaveLength(2);
    } finally {
      await Promise.all(Object.values(peers).map((peer) => peer.close()));
    }
  });
});
