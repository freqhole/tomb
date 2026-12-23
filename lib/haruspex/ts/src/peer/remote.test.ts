import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import { createLoopbackChannel } from "../testing/peer/bridge-channel.js";
import type { PeerResult } from "./api.js";
import { createRemotePeer, type BridgeReply, type BridgeRequest, type RemotePeer } from "./remote.js";

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../../rust/fixtures/peer/${name}`, import.meta.url), "utf8"));

const calls = fixture("calls.json") as { request: BridgeRequest; reply: BridgeReply }[];
const KEYS = {
  nancy: "ed25519-v1:f0826b2c31f5b67b0ee73fb040548cd34bce4ac660973063c8243d175e34940d",
  sluggo: "ed25519-v1:f2de2ad396bb585c87c1584ac40776668a9ef65f309df76b7046c89a0399915d",
  fritzi: "ed25519-v1:7d702d3e1b691ab66035be131af5811c6a58e09a2a7ec1f3a39cc109a013c4bf",
  butch: "ed25519-v1:8cfefff1774bbc0f17b7c8fa7c5b4babf023a5d8e943406e1f5b68b970d68f53",
  irma: "ed25519-v1:a17149aef5f28788e25a00d4ef892d4e44c5172fb3a9647abb78a08aa0c018d6",
};

type Params = Record<string, never>;
const invoke: Record<string, (peer: RemotePeer, params: Params) => Promise<PeerResult>> = {
  addFriend: (peer, { to, introduction }) => peer.addFriend(to, introduction),
  respondToRequest: (peer, { requestId, action }) => peer.respondToRequest(requestId, action),
  manageFriend: (peer, { personId, action, value }) => peer.manageFriend(personId, action, value),
  unblock: (peer, { personId }) => peer.unblock(personId),
  setReachability: (peer, { reachability }) => peer.setReachability(reachability),
  setPresenceAudience: (peer, { audience }) => peer.setPresenceAudience(audience),
};

describe("createRemotePeer over the shared bridge fixtures", () => {
  it("sends each fixture request and maps its reply to a peer result", async () => {
    let expected: { request: BridgeRequest; reply: BridgeReply } | undefined;
    const peer = createRemotePeer(createLoopbackChannel((request) => {
      expect(request).toEqual(expected?.request);
      return expected!.reply;
    }));
    const skipped: string[] = [];
    for (const call of calls) {
      const run = invoke[call.request.method];
      if (run === undefined) {
        skipped.push(call.request.method);
        continue;
      }
      expected = call;
      const result = await run(peer, call.request.params as Params);
      if (call.reply.ok) {
        expect(result).toEqual({ ok: true });
      } else {
        const { code, message, capability } = call.reply.error;
        expect(result).toEqual(code === "not_implemented"
          ? { ok: false, reason: "not_implemented", capability }
          : { ok: false, reason: code === "refused" ? "refused" : "failed", detail: message });
      }
    }
    expect(skipped).toEqual(["wave"]);
  });

  it("projects the fixture snapshot into the panel view-models", async () => {
    const peer = createRemotePeer(createLoopbackChannel(({ method }) => {
      expect(method).toBe("snapshot");
      return { ok: true, value: fixture("snapshot.json") };
    }));
    const snapshot = await peer.snapshot();

    expect(snapshot.self).toMatchObject({ id: KEYS.nancy, name: "nancy" });
    expect(snapshot.friends.groups.flatMap((group) => group.friends).map((friend) => ({
      id: friend.person.id, name: friend.person.name, presence: friend.presence, alias: friend.alias, tags: friend.tags,
    }))).toEqual([
      { id: KEYS.fritzi, name: "fritzi", presence: "unknown", alias: undefined, tags: [] },
      { id: KEYS.sluggo, name: "sluggo", presence: "online", alias: "slug", tags: ["pond"] },
    ]);
    expect(snapshot.requests.incoming.map(({ person, status, introduction }) => [person.name, status, introduction]))
      .toEqual([
        ["oona goosepimple", "accepted", undefined],
        ["phil fumble", "declined", undefined],
        ["rollo", "pending", "we met at the pond"],
      ]);
    expect(snapshot.requests.pendingCount).toBe(1);
    expect(snapshot.requests.outgoing.map(({ person, status }) => [person.id, status])).toEqual([
      [KEYS.sluggo, "accepted"],
      [KEYS.butch, "pending"],
      [KEYS.fritzi, "accepted"],
    ]);
    expect(snapshot.attempts[KEYS.butch]).toMatchObject({ state: "pending", introduction: "hi butch, it is nancy" });
    expect(snapshot.blocked.map((person) => person.id)).toEqual([KEYS.irma]);
    expect(snapshot.presence).toEqual({ audience: "everyone" });
    expect(snapshot.reachability).toBe("friends");
    expect(snapshot.findings).toEqual([]);
  });
});

describe("createRemotePeer", () => {
  it("calls subscribers on a changed event until cancelled", () => {
    const channel = createLoopbackChannel(() => ({ ok: true, value: null }));
    const listener = vi.fn();
    const cancel = createRemotePeer(channel).subscribe(listener);
    channel.emit({ type: "changed" });
    channel.emit({ type: "other" });
    cancel();
    channel.emit({ type: "changed" });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("reports a broken channel as failed and a failed snapshot as an error", async () => {
    const peer = createRemotePeer(createLoopbackChannel(({ method }) => {
      if (method === "unblock") throw new Error("channel closed");
      return { ok: false, error: { code: "failed", message: "store unavailable" } };
    }));
    expect(await peer.unblock(KEYS.irma)).toEqual({ ok: false, reason: "failed", detail: "channel closed" });
    await expect(peer.snapshot()).rejects.toThrow("store unavailable");
  });
});
