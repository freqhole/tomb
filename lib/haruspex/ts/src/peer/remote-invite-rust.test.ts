import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { z } from "zod";
import { decodeShareToken, inviteForms } from "../share/codec.js";
import { createHttpChannel } from "../testing/peer/bridge-channel.js";
import type { AdminInviteOptions } from "./admin.js";
import { createRemotePeer } from "./remote.js";

const enabled = process.env.HARUSPEX_LIVE_RUST_BRIDGE === "1";
const scenarios = z.array(z.strictObject({
  name: z.string(),
  options: z.strictObject({
    role: z.enum(["viewer", "member"]), uses: z.int().optional(), expiresHours: z.int().optional(),
  }),
  bound: z.boolean(), maxUses: z.int(), changeTo: z.enum(["viewer", "member"]),
})).parse(JSON.parse(readFileSync(new URL("../../../rust/fixtures/invites/admin.json", import.meta.url), "utf8")));
const endpointsSchema = z.object({
  nancy: z.string().url(), sluggo: z.string().url(), authority: z.string(), token: z.string(),
  member: z.string().url(), otherAdmin: z.string().url(), recipient: z.string(), relay: z.string(),
});

it.skipIf(!enabled)("manages, inspects and redeems app invites through the TypeScript facade against the Rust bridge", async () => {
  const child = spawn("cargo", [
    "run", "--quiet", "--manifest-path", fileURLToPath(new URL("../../../rust/Cargo.toml", import.meta.url)),
    "--example", "remote-invite-bridge", "--features", "test-utils",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  let logs = "";
  let closed = false;
  child.once("close", () => { closed = true; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { logs += chunk; });
  try {
    const endpoints = await new Promise<z.infer<typeof endpointsSchema>>((resolve, reject) => {
      const output = createInterface({ input: child.stdout });
      output.once("line", (line) => {
        try {
          resolve(endpointsSchema.parse(JSON.parse(line)));
        } catch { reject(new Error("invalid invite test bridge endpoints")); }
      });
      child.once("error", reject);
      child.once("close", (code) => reject(new Error(`Rust invite bridge exited (${code}): ${logs}`)));
    });
    const nancy = createRemotePeer(createHttpChannel(endpoints.nancy, endpoints.token));
    const sluggo = createRemotePeer(createHttpChannel(endpoints.sluggo, endpoints.token));
    const member = createRemotePeer(createHttpChannel(endpoints.member, endpoints.token));
    const otherAdmin = createRemotePeer(createHttpChannel(endpoints.otherAdmin, endpoints.token));
    const wall = { kind: "app", id: "wall" } as const;
    const admin = await nancy.admin(wall);
    await expect(member.admin(wall)).rejects.toMatchObject({ reason: "not_admin" });
    await expect(otherAdmin.admin(wall)).rejects.toMatchObject({ reason: "not_admin" });
    const other = await otherAdmin.admin({ kind: "app", id: "other" });
    const managedCodes: string[] = [];
    for (const scenario of scenarios) {
      const options: AdminInviteOptions = {
        ...scenario.options, ...(scenario.bound ? { recipient: endpoints.recipient } : {}),
      };
      const before = Math.floor(Date.now() / 1000) * 1000;
      const [code] = await admin.invites.generate(options);
      managedCodes.push(code);
      const row = (await admin.invites.list()).find(row => row.code === code);
      expect(row, scenario.name).toMatchObject({
        code, role: options.role, active: true, resource: "wall", uses: 0,
        maxUses: scenario.maxUses, status: "available",
      });
      expect(row?.recipient).toBe(options.recipient);
      if (options.expiresHours !== undefined) {
        expect(row?.expiresAt).toBeGreaterThanOrEqual(before + options.expiresHours * 3_600_000);
        expect(row?.expiresAt).toBeLessThanOrEqual(Date.now() + options.expiresHours * 3_600_000);
      } else {
        expect(row?.expiresAt).toBeUndefined();
      }
      const payload = await admin.invites.payload(code);
      expect(payload).toEqual({
        kind: "invite", nodeId: endpoints.authority, resourceId: "wall", code, title: "the wall",
        relayHints: [endpoints.relay], inviter: { name: "nancy", key: endpoints.authority },
      });
      const forms = inviteForms(payload, { shareUrls: ["https://example.test"] });
      expect(decodeShareToken(forms.plain)).toEqual(payload);
      expect(forms.https?.split("#")[0]).not.toContain(code);
      expect(await other.invites.list()).toEqual([]);
      await expect(other.invites.payload(code)).rejects.toMatchObject({ reason: "not_found" });
      await expect(other.invites.changeRole(code, scenario.changeTo)).rejects.toMatchObject({ reason: "not_found" });
      await expect(other.invites.revoke(code)).rejects.toMatchObject({ reason: "not_found" });
      await admin.invites.changeRole(code, scenario.changeTo);
      await admin.invites.revoke(code);
      expect((await admin.invites.list()).find(row => row.code === code)).toMatchObject({
        role: scenario.changeTo, active: false, status: "revoked",
      });
      await expect(admin.invites.payload(code)).rejects.toMatchObject({ reason: "not_found" });
    }
    const [code] = await admin.invites.generate({ role: "viewer" });
    const input = { authority: endpoints.authority, resource: "wall", code };
    expect(await sluggo.invites.inspect(input)).toMatchObject({ status: "available", role: "viewer" });
    expect(await sluggo.invites.inspect(input)).toMatchObject({ status: "available", role: "viewer" });
    expect((await nancy.notifications.list()).filter(row => row.kind === "admin-event")).toHaveLength(0);
    expect(await sluggo.invites.redeem(input)).toEqual({ status: "joined", role: "viewer" });
    expect((await admin.invites.list()).find(row => row.code === code)).toMatchObject({
      uses: 1, maxUses: 1, status: "used_up",
    });
    expect(await sluggo.invites.redeem(input)).toEqual({ status: "joined", role: "viewer" });
    expect(await sluggo.apps.list()).toMatchObject({ ok: true, value: [{ id: "wall" }] });
    const source = nancy.inbox.list();
    await source.loadMore("end");
    const joins = source.items().filter(row => row.kind === "admin-event");
    expect(joins).toHaveLength(1);
    expect(joins[0]).toMatchObject({
      app: "wall", summary: { key: "inbox-notification-member-joined", values: { name: "sluggo", app: "the wall", role: "viewer" } },
    });
    const notifications = (await nancy.notifications.list()).filter(row => row.kind === "admin-event");
    expect(notifications).toHaveLength(1);
    for (const secret of [code, ...managedCodes]) {
      expect(logs).not.toContain(secret);
      expect(JSON.stringify([joins, notifications])).not.toContain(secret);
    }
    expect((await sluggo.outbox.list()).items).toEqual([]);
  } finally {
    if (!closed) {
      child.kill("SIGTERM");
      await new Promise<void>(resolve => child.once("close", () => resolve()));
    }
  }
}, 300_000);
