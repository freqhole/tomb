import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { createLoopbackChannel } from "../../testing/peer/bridge-channel.js";
import { castKey } from "../../testing/peer/cast.js";
import type { BridgeReply, BridgeRequest } from "../remote.js";
import { createRemoteBootstrap } from "./remote.js";

const fixture = (file: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../../../rust/fixtures/peer/${file}`, import.meta.url), "utf8"));
const calls = fixture("bootstrap-calls.json") as { request: BridgeRequest; reply: BridgeReply }[];

it("opens and creates through the shared bootstrap bridge calls", async () => {
  let state = calls[1]!.reply;
  const channel = createLoopbackChannel((request) => {
    if (request.method === "bootstrap_state") return state;
    if (request.method === "snapshot") return { ok: true, value: fixture("snapshot.json") };
    if (request.method === "outboxList") return { ok: true, value: { items: [], next: null } };
    const recorded = calls.find(({ request: expected }) =>
      expected.method === request.method && JSON.stringify(expected.params) === JSON.stringify(request.params));
    if (!recorded) throw new Error(`unexpected call: ${JSON.stringify(request)}`);
    if (request.method === "bootstrap_create_identity" && recorded.reply.ok) state = calls[6]!.reply;
    return recorded.reply;
  });
  const remote = createRemoteBootstrap(channel);
  expect(remote.state()).toEqual({ phase: "checking" });
  expect(await remote.open()).toEqual({ ok: true });
  expect(remote.state()).toEqual({ phase: "empty" });
  expect(remote.capabilities()).toEqual({ connectExisting: true, restore: false });
  expect(await remote.createIdentity({ name: " " })).toEqual({
    ok: false, reason: "invalid_profile", field: "name", error: "display_name_required",
  });
  expect(await remote.cancel()).toEqual({ ok: true });
  expect(await remote.createIdentity({ name: "nancy" })).toEqual({ ok: true });
  const ready = remote.state();
  if (ready.phase !== "ready") throw new Error("expected a ready remote peer");
  expect((await ready.peer.snapshot()).self.name).toBe("nancy");
});

it("refreshes the offer over change events and scopes confirmation to that offer", async () => {
  const capabilities = { connectExisting: true, restore: false };
  let state: unknown = { phase: "empty", capabilities };
  const offer = { text: "current-offer", phase: "showing_offer" };
  const call = vi.fn((request: BridgeRequest): BridgeReply => {
    switch (request.method) {
      case "bootstrap_state": return { ok: true, value: state };
      case "bootstrap_connect_existing":
        state = { phase: "linking", offer, capabilities };
        return { ok: true, value: offer.text };
      case "bootstrap_confirm_link":
        state = { phase: "ready", capabilities };
        return { ok: true, value: null };
      default: throw new Error(`unexpected call: ${request.method}`);
    }
  });

  const channel = createLoopbackChannel(call);
  const remote = createRemoteBootstrap(channel);
  await remote.open();
  const listener = vi.fn();
  const stop = remote.subscribe(listener);
  const draft = { name: "local name", accent: 0 };
  expect(await remote.connectExisting(draft)).toEqual({ ok: true, value: offer.text });
  expect(call).toHaveBeenCalledWith({ method: "bootstrap_connect_existing", params: { draft } });
  state = { phase: "linking", capabilities, offer: { ...offer, phase: "comparing_code", words: ["a", "b", "c", "d"] } };
  channel.emit({ type: "changed" });
  await vi.waitFor(() => expect(listener).toHaveBeenLastCalledWith({
    phase: "linking", offer: { ...offer, phase: "comparing_code", words: ["a", "b", "c", "d"] },
  }));
  expect(await remote.confirmLink(true)).toEqual({ ok: true });
  expect(call).toHaveBeenCalledWith({
    method: "bootstrap_confirm_link", params: { offer: offer.text, accepted: true },
  });
  expect(remote.state().phase).toBe("ready");
  stop();
});

it("looks up a bootstrap backup copy using the existing found-copy response", async () => {
  const call = vi.fn((request: BridgeRequest): BridgeReply => {
    if (request.method === "bootstrap_state") {
      return { ok: true, value: { phase: "empty", capabilities: { connectExisting: false, restore: true } } };
    }
    if (request.method === "bootstrap_find_backup_copy") {
      return { ok: true, value: { file: "AQ", hub: castKey("rollo") } };
    }
    throw new Error(`unexpected call: ${request.method}`);
  });
  const remote = createRemoteBootstrap(createLoopbackChannel(call));
  await remote.open();
  expect(await remote.findBackupCopy("recovery-code")).toEqual({
    ok: true, value: { bytes: new Uint8Array([1]), hub: castKey("rollo") },
  });
  expect(call).toHaveBeenCalledWith({ method: "bootstrap_find_backup_copy", params: { code: "recovery-code" } });
});
