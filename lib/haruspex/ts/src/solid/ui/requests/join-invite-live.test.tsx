// @vitest-environment jsdom

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath, URL as NodeURL } from "node:url";
import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { createRemotePeer } from "../../../peer/remote.js";
import { shareFragment } from "../../../share/codec.js";
import { createHttpChannel } from "../../../testing/peer/bridge-channel.js";
import { InboxList } from "../inbox/inbox-list.jsx";
import { memorySource } from "../list/source.js";
import { navigate } from "../social-panel/route.js";
import { createJoinInviteSource } from "./join-invite-source.js";

it.skipIf(process.env.HARUSPEX_LIVE_RUST_BRIDGE !== "1")("joins through the UI source and appears once in the admin inbox", async () => {
  const child = spawn("cargo", [
    "run", "--quiet", "--manifest-path", fileURLToPath(new NodeURL("../../../../../rust/Cargo.toml", import.meta.url)),
    "--example", "remote-invite-bridge", "--features", "test-utils",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  let closed = false;
  child.once("close", () => { closed = true; });
  child.stderr.resume();
  try {
    const endpoints = await new Promise<{ nancy: string; sluggo: string; authority: string; token: string }>((resolve, reject) => {
      const output = createInterface({ input: child.stdout });
      output.once("line", line => {
        try {
          resolve(z.object({ nancy: z.string().url(), sluggo: z.string().url(), authority: z.string(), token: z.string() }).parse(JSON.parse(line)));
        } catch { reject(new Error("invalid invite test bridge endpoints")); }
      });
      child.once("error", reject);
      child.once("close", code => reject(new Error(`invite bridge exited (${code})`)));
    });
    const admin = createRemotePeer(createHttpChannel(endpoints.nancy, endpoints.token));
    const joiner = createRemotePeer(createHttpChannel(endpoints.sluggo, endpoints.token));
    const appAdmin = await admin.admin({ kind: "app", id: "wall" });
    expect(await appAdmin.members.list()).not.toContainEqual(expect.objectContaining({ name: "sluggo" }));
    const [code] = await appAdmin.invites.generate({ role: "viewer" });
    const text = shareFragment({ kind: "invite", nodeId: endpoints.authority, resourceId: "wall", code, title: "wall" });
    const storage = new Map<string, string>();
    const source = createJoinInviteSource(joiner, { resourceId: "wall", storage: {
      getItem: key => storage.get(key) ?? null, setItem: (key, value) => { storage.set(key, value); },
    } });
    const preview = await source.inspect(text);
    expect(preview).toMatchObject({ resource: "wall" });
    expect(preview).not.toHaveProperty("role");
    expect(await appAdmin.members.list()).not.toContainEqual(expect.objectContaining({ name: "sluggo" }));
    expect(await preview!.join({ befriend: false })).toEqual({ status: "joined", role: "viewer" });
    expect(await preview!.join({ befriend: false })).toEqual({ status: "joined", role: "viewer" });
    expect(await appAdmin.members.list()).toContainEqual(expect.objectContaining({ name: "sluggo", role: "viewer", status: "active" }));
    const inbox = admin.inbox.list();
    await inbox.loadMore("end");
    const joins = inbox.items().filter(row => row.kind === "admin-event");
    expect(joins).toHaveLength(1);
    expect(joins[0]).toMatchObject({ app: "wall", summary: { key: "inbox-notification-member-joined", values: { name: "sluggo", app: "the wall", role: "viewer" } } });
    expect(navigate(joins[0]!.target)).toEqual({ tab: "inbox", screens: [{ screen: "app", id: "wall" }] });
    expect(JSON.stringify(joins)).not.toContain(code);
    const host = document.body.appendChild(document.createElement("div"));
    let route: ReturnType<typeof navigate> | undefined;
    const dispose = render(() => <InboxList entry={{ ...joins[0]!, category: "incoming" }}
      list={() => memorySource([])} actionable={1} onOpen={entry => {
        route = navigate({ kind: entry.target?.kind ?? entry.kind, id: entry.target!.id });
      }}
      act={() => {}} setState={() => {}} dismissAll={() => ({ undo: () => {}, undoMs: 0 })} />, host);
    try {
      expect(host.textContent?.replace(/[\u2068\u2069]/g, "")).toContain("sluggo joined the wall as viewer");
      expect(host.querySelector("strong")?.textContent).toBe("the wall");
      host.querySelector<HTMLButtonElement>("[data-row-trigger]")!.click();
      await vi.waitFor(() => expect(route).toEqual({ tab: "inbox", screens: [{ screen: "app", id: "wall" }] }));
    } finally {
      dispose();
      host.remove();
    }
  } finally {
    if (!closed) {
      child.kill("SIGTERM");
      await new Promise<void>(resolve => child.once("close", () => resolve()));
    }
  }
}, 300_000);
