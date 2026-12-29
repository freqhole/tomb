import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { z } from "zod";
import { createHttpChannel } from "../testing/peer/bridge-channel.js";
import { createRemotePeer } from "./remote.js";

const enabled = process.env.HARUSPEX_LIVE_RUST_BRIDGE === "1";

it.skipIf(!enabled)("inspects and redeems through the TypeScript facade against the Rust bridge", async () => {
  const child = spawn("cargo", [
    "run", "--quiet", "--manifest-path", fileURLToPath(new URL("../../../rust/Cargo.toml", import.meta.url)),
    "--example", "remote-invite-bridge", "--features", "test-utils",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  let logs = "";
  let closed = false;
  child.once("close", () => { closed = true; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { logs += chunk; });
  try {
    const endpoints = await new Promise<{ nancy: string; sluggo: string; authority: string; token: string }>((resolve, reject) => {
      const output = createInterface({ input: child.stdout });
      output.once("line", (line) => {
        try {
          resolve(z.object({
            nancy: z.string().url(), sluggo: z.string().url(), authority: z.string(), token: z.string(),
          }).parse(JSON.parse(line)));
        } catch { reject(new Error("invalid invite test bridge endpoints")); }
      });
      child.once("error", reject);
      child.once("close", (code) => reject(new Error(`Rust invite bridge exited (${code}): ${logs}`)));
    });
    const nancy = createRemotePeer(createHttpChannel(endpoints.nancy, endpoints.token));
    const sluggo = createRemotePeer(createHttpChannel(endpoints.sluggo, endpoints.token));
    const admin = await nancy.admin({ kind: "app", id: "wall" });
    const [code] = await admin.invites.generate({ role: "viewer" });
    const input = { authority: endpoints.authority, resource: "wall", code };
    expect(await sluggo.invites.inspect(input)).toMatchObject({ status: "available", role: "viewer" });
    expect(await sluggo.invites.inspect(input)).toMatchObject({ status: "available", role: "viewer" });
    expect((await nancy.notifications.list()).filter(row => row.kind === "admin-event")).toHaveLength(0);
    expect(await sluggo.invites.redeem(input)).toEqual({ status: "joined", role: "viewer" });
    expect(await sluggo.invites.redeem(input)).toEqual({ status: "joined", role: "viewer" });
    expect(await sluggo.apps.list()).toMatchObject({ ok: true, value: [{ id: "wall" }] });
    const source = nancy.inbox.list();
    await source.loadMore("end");
    const joins = source.items().filter(row => row.kind === "admin-event");
    expect(joins).toHaveLength(1);
    expect(joins[0]).toMatchObject({
      app: "wall", summary: { key: "inbox-notification-member-joined", values: { name: "sluggo", app: "wall", role: "viewer" } },
    });
    expect(JSON.stringify(joins)).not.toContain(code);
    const notifications = (await nancy.notifications.list()).filter(row => row.kind === "admin-event");
    expect(notifications).toHaveLength(1);
    expect(JSON.stringify(notifications)).not.toContain(code);
    expect(logs).not.toContain(code);
    expect((await sluggo.outbox.list()).items).toEqual([]);
  } finally {
    if (!closed) {
      child.kill("SIGTERM");
      await new Promise<void>(resolve => child.once("close", () => resolve()));
    }
  }
}, 300_000);
