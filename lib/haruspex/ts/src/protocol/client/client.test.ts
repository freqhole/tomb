import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  relayedOutcomeFromWire,
  relayedOutcomeToWire,
  relayedRequestFromWire,
  relayedRequestToWire,
  type SocialRecordOptions,
} from "../../social/index.js";
import {
  createFriendzClient,
  type BiStreamLike,
  type FriendzClient,
} from "./client.js";
import type { FriendzMessage } from "../codec.js";
import { encodeRawGossipDigest } from "../gossip.js";
import { handledProbes, PROBE, type Probe } from "../kinds/test-kind.js";

const ALPN = "freqhole-friendz/1";

/** a minimal async queue backing an in-memory duplex BiStreamLike pair. */
function createQueue<T>() {
  const items: T[] = [];
  const waiters: Array<(value: T | null) => void> = [];
  let closed = false;
  return {
    push(item: T): void {
      if (closed) return;
      const waiter = waiters.shift();
      if (waiter) waiter(item);
      else items.push(item);
    },
    pop(): Promise<T | null> {
      if (items.length > 0) return Promise.resolve(items.shift()!);
      if (closed) return Promise.resolve(null);
      return new Promise((resolve) => waiters.push(resolve));
    },
    close(): void {
      closed = true;
      while (waiters.length > 0) waiters.shift()!(null);
    },
  };
}

/** two BiStreamLike ends wired to each other - no real transport involved. */
function createDuplexPair(
  nodeIdA: string,
  nodeIdB: string,
): { streamA: BiStreamLike; streamB: BiStreamLike } {
  const aToB = createQueue<Uint8Array>();
  const bToA = createQueue<Uint8Array>();

  const streamA: BiStreamLike = {
    peer_node_id: () => nodeIdB,
    alpn: () => ALPN,
    write_message: async (data) => {
      aToB.push(data);
    },
    read_message: () => bToA.pop(),
    close: () => {
      aToB.close();
    },
  };

  const streamB: BiStreamLike = {
    peer_node_id: () => nodeIdA,
    alpn: () => ALPN,
    write_message: async (data) => {
      bToA.push(data);
    },
    read_message: () => aToB.pop(),
    close: () => {
      bToA.close();
    },
  };

  return { streamA, streamB };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function createInboundStream(
  peerId: string,
  incoming: Uint8Array[],
  writes: Uint8Array[],
): BiStreamLike {
  let index = 0;
  return {
    peer_node_id: () => peerId,
    alpn: () => ALPN,
    write_message: async (data) => {
      writes.push(data);
    },
    read_message: async () => incoming[index++] ?? null,
    close: () => {},
  };
}

let clients: Array<Pick<FriendzClient, "destroy">> = [];

function track<T extends Pick<FriendzClient, "destroy">>(client: T): T {
  clients.push(client);
  return client;
}

afterEach(() => {
  for (const client of clients) client.destroy();
  clients = [];
  vi.useRealTimers();
});

describe("createFriendzClient", () => {
  it("reports negotiation only on the stream that completed the handshake", async () => {
    const { streamA, streamB } = createDuplexPair("node-a", "node-b");
    const observedA = vi.fn();
    const observedB = vi.fn();
    const nodeA = track(createFriendzClient({
      getNode: async () => { throw new Error("unused"); },
      localNodeId: "node-a", localUsername: "alice", onGossipStreamContext: observedA,
    }));
    const nodeB = track(createFriendzClient({
      getNode: async () => { throw new Error("unused"); },
      localNodeId: "node-b", localUsername: "bob", onGossipStreamContext: observedB,
    }));
    nodeA.handleIncomingStream(streamA);
    nodeB.handleIncomingStream(streamB);
    const digest = { type: "gossip-digest", v: 1, future: { retained: true } };

    await nodeA.sendRawGossipDigest("node-b", digest);
    await flush();
    expect(observedB.mock.calls[0]![0].agreed).toBeUndefined();
    await nodeA.sendMessage("node-b", {
      kind: "core",
      message: { type: "hello", v: 1, nodeId: "node-a",
        capabilities: { browse: "knock", features: { relay: 2 }, agent: { name: "skein", version: "1.2.3+local" } } },
    });
    await flush();
    await nodeB.sendMessage("node-a", {
      kind: "core",
      message: { type: "hello-ok", v: 1, nodeId: "node-b",
        capabilities: { browse: "knock", features: { relay: 1 }, agent: { name: "freqhole:b", version: "2.0.0" } } },
    });
    await flush();
    await nodeA.sendRawGossipDigest("node-b", digest);
    await nodeB.sendRawGossipDigest("node-a", digest);
    await flush();
    const context = observedB.mock.calls[1]![0];
    expect(context.peerNodeId).toBe("node-a");
    expect(context.agreed.supports("relay")).toBe(1);
    expect(context.agent).toEqual({ name: "skein", version: { major: 1, minor: 2, patch: 3, prerelease: [] } });
    expect(context.payloadBytes).toBe(encodeRawGossipDigest(digest).byteLength);
    expect(context.digest).toEqual(digest);
    expect(observedA.mock.calls[0]![0].agreed.supports("relay")).toBe(1);
    expect(observedA.mock.calls[0]![0].agent.name).toBe("freqhole:b");

    const otherStream = createInboundStream("node-a", [encodeRawGossipDigest(digest)], []);
    nodeB.handleIncomingStream(otherStream);
    await flush();
    expect(observedB.mock.calls[2]![0].agreed).toBeUndefined();
    expect(observedB.mock.calls[2]![0].agent).toBeUndefined();
  });

  it("invalidates stream negotiation when a hello claims another node", async () => {
    const { streamA, streamB } = createDuplexPair("node-a", "node-b");
    const observed = vi.fn();
    const nodeA = track(createFriendzClient({
      getNode: async () => { throw new Error("unused"); },
      localNodeId: "node-a", localUsername: "alice",
    }));
    const nodeB = track(createFriendzClient({
      getNode: async () => { throw new Error("unused"); },
      localNodeId: "node-b", localUsername: "bob", onGossipStreamContext: observed,
    }));
    nodeA.handleIncomingStream(streamA);
    nodeB.handleIncomingStream(streamB);
    await nodeA.sendMessage("node-b", {
      kind: "core",
      message: { type: "hello", v: 1, nodeId: "node-a",
        capabilities: { browse: "knock", features: { relay: 1 } } },
    });
    await flush();
    await nodeB.sendMessage("node-a", {
      kind: "core",
      message: { type: "hello-ok", v: 1, nodeId: "node-b",
        capabilities: { browse: "knock", features: { relay: 1 } } },
    });
    await flush();
    await nodeA.sendMessage("node-b", {
      kind: "core",
      message: { type: "hello", v: 1, nodeId: "someone-else",
        capabilities: { browse: "knock", features: { relay: 1 } } },
    });
    await nodeA.sendRawGossipDigest("node-b", { type: "gossip-digest" });
    await flush();
    expect(observed).toHaveBeenCalledOnce();
    expect(observed.mock.calls[0]![0].agreed).toBeUndefined();
  });

  it("does not report context from a replaced stream", async () => {
    const pending = createQueue<Uint8Array>();
    const old: BiStreamLike = {
      peer_node_id: () => "node-a",
      alpn: () => ALPN,
      read_message: () => pending.pop(),
      write_message: async () => {},
      close: () => {},
    };
    const observed = vi.fn();
    const client = track(createFriendzClient({
      getNode: async () => { throw new Error("unused"); },
      localNodeId: "node-b", localUsername: "bob", onGossipStreamContext: observed,
    }));
    client.handleIncomingStream(old);
    client.handleIncomingStream(createInboundStream("node-a", [], []));
    pending.push(encodeRawGossipDigest({ type: "gossip-digest" }));
    await flush();
    expect(observed).not.toHaveBeenCalled();
    pending.close();
  });

  it("does not attribute context to a different outbound peer", async () => {
    const { streamA, streamB } = createDuplexPair("node-a", "other-peer");
    const observed = vi.fn();
    const raw = vi.fn();
    const client = track(createFriendzClient({
      getNode: async () => ({
        node_id: () => "node-a",
        open_bi: async () => streamA,
      }),
      localNodeId: "node-a", localUsername: "alice",
      onGossipStreamContext: observed, onRawGossipDigest: raw,
    }));
    await client.sendMessage("node-b", {
      kind: "core",
      message: { type: "heartbeat", v: 1, nodeId: "node-a", username: "alice" },
    });
    await streamB.write_message(encodeRawGossipDigest({ type: "gossip-digest" }));
    await flush();
    expect(raw).toHaveBeenCalledOnce();
    expect(observed).not.toHaveBeenCalled();
    streamB.close();
  });

  it("does not report context on a stream with another ALPN", async () => {
    const stream = createInboundStream("node-a", [
      encodeRawGossipDigest({ type: "gossip-digest" }),
    ], []);
    stream.alpn = () => "another-protocol";
    const observed = vi.fn();
    const client = track(createFriendzClient({
      getNode: async () => { throw new Error("unused"); },
      localNodeId: "node-b", localUsername: "bob", onGossipStreamContext: observed,
    }));
    client.handleIncomingStream(stream);
    await flush();
    expect(observed).not.toHaveBeenCalled();
  });

  it("round-trips filtered raw gossip through transport and social record adapters", async () => {
    const fixture = JSON.parse(readFileSync(new URL(
      "../../../../rust/fixtures/protocol/relay/gossip-digest-relay.json", import.meta.url,
    ), "utf8")) as { input: {
      pendingFriendRequests: Record<string, unknown>[];
      friendRequestOutcomes: Record<string, unknown>[];
    } };
    const unknown = JSON.parse(readFileSync(new URL(
      "../../../../rust/fixtures/social/gossip-legacy-fields.json", import.meta.url,
    ), "utf8")) as { request: Record<string, unknown>; outcome: Record<string, unknown> };
    const request = { ...fixture.input.pendingFriendRequests[0], ...unknown.request };
    const outcome = { ...fixture.input.friendRequestOutcomes[0], ...unknown.outcome };
    const raw = {
      type: "gossip-digest",
      v: 1,
      futureTop: { retained: [] },
      pendingFriendRequests: [request],
      friendRequestOutcomes: [outcome, { ...outcome, outcome: "future" }],
      pendingKnocks: [{
        knockId: "k", nodeId: "node-alice", message: "hello",
        scope: { kind: "future" }, knockedAt: "2026-07-01T00:00:00Z",
      }],
    };
    const filtered = { ...raw, friendRequestOutcomes: [outcome], pendingKnocks: [] };
    const peerA = `ed25519-v1:${"a".repeat(64)}`;
    const peerB = `ed25519-v1:${"b".repeat(64)}`;
    const options: SocialRecordOptions = {
      gossip: {
        read: {
          envelope: { id: "relay-1", rev: 0, updated_at: 1, deleted_at: null, v: 1 },
          requestId: "request-1",
          resolvePeer: node => node === "node-alice" ? peerA : peerB,
          parseTimestamp: value => Date.parse(value),
        },
        write: {
          nodeId: key => key === peerA ? "node-alice" : "node-bob",
          formatTimestamp: value => new Date(value).toISOString().replace(".000Z", "Z"),
        },
      },
    };
    const { streamA, streamB } = createDuplexPair("node-a", "node-b");
    const rawA = vi.fn();
    const rawB = vi.fn();
    const onMessage = vi.fn();
    const dropped = vi.fn();
    const unsupported = vi.fn();
    const decodeError = vi.fn();
    const nodeA = track(createFriendzClient({
      getNode: async () => { throw new Error("unused"); },
      localNodeId: "node-a", localUsername: "alice", onRawGossipDigest: rawA,
    }));
    const nodeB = track(createFriendzClient({
      getNode: async () => { throw new Error("unused"); },
      localNodeId: "node-b", localUsername: "bob", onRawGossipDigest: rawB,
      onMessage, onDroppedEntries: dropped, onUnsupported: unsupported, onDecodeError: decodeError,
    }));
    nodeA.handleIncomingStream(streamA);
    nodeB.handleIncomingStream(streamB);

    await streamA.write_message(new TextEncoder().encode(JSON.stringify(raw)));
    await flush();
    expect(dropped).toHaveBeenCalledWith({
      peerNodeId: "node-a", messageType: "gossip-digest", droppedEntries: 2,
    });
    expect(rawB).toHaveBeenCalledWith(filtered, "node-a");
    expect(onMessage.mock.calls[0]![0].message.pendingFriendRequests[0]).not.toHaveProperty("future");
    const received = rawB.mock.calls[0]![0] as typeof filtered;
    const carried = {
      ...received,
      pendingFriendRequests: [
        relayedRequestToWire(relayedRequestFromWire(received.pendingFriendRequests[0], options), options),
      ],
      friendRequestOutcomes: [
        relayedOutcomeToWire(relayedOutcomeFromWire(received.friendRequestOutcomes[0], options), options),
      ],
    };
    expect(carried).toEqual(filtered);
    await nodeB.sendRawGossipDigest("node-a", carried);
    await flush();
    expect(rawA).toHaveBeenCalledWith(filtered, "node-b");

    await expect(nodeB.sendRawGossipDigest("node-a", raw)).rejects.toThrow(/unsupported/);
    await expect(nodeB.sendRawGossipDigest("node-a", { ...filtered, v: 2 })).rejects.toThrow();
    await expect(nodeB.sendRawGossipDigest("node-a", { ...filtered, extra: undefined })).rejects.toThrow();
    expect(rawA).toHaveBeenCalledTimes(1);

    await streamA.write_message(new TextEncoder().encode(JSON.stringify({ ...filtered, v: 2 })));
    await streamA.write_message(new TextEncoder().encode(JSON.stringify({
      type: "gossip-digest", friendRequestOutcomes: [{ outcome: 1 }],
    })));
    await flush();
    expect(unsupported).toHaveBeenCalledOnce();
    expect(decodeError).toHaveBeenCalledOnce();
    expect(rawB).toHaveBeenCalledTimes(1);
  });

  it("dispatches a registered kind over a client stream to the message handler", async () => {
    handledProbes.length = 0;
    const { streamA, streamB } = createDuplexPair("node-a", "node-b");
    const onMessage = vi.fn();
    const nodeB = track(createFriendzClient<Probe>({
      getNode: async () => { throw new Error("unused"); },
      localNodeId: "node-b",
      localUsername: "bob",
      additionalKinds: [PROBE],
      onMessage,
    }));
    nodeB.handleIncomingStream(streamB);
    const nodeA = track(createFriendzClient<Probe>({
      getNode: async () => ({ node_id: () => "node-a", open_bi: async () => streamA }),
      localNodeId: "node-a",
      localUsername: "alice",
      additionalKinds: [PROBE],
    }));
    await nodeA.sendMessage("node-b", {
      kind: "core",
      message: { type: "registry-probe", v: 1, text: "hello", future: { retained: [] } },
    });
    await flush();
    expect(onMessage).toHaveBeenCalledWith(
      { kind: "core", message: { type: "registry-probe", v: 1, text: "hello", future: { retained: [] } } },
      "node-a",
    );
    expect(handledProbes).toEqual([{
      message: { type: "registry-probe", v: 1, text: "hello", future: { retained: [] } },
      fromNodeId: "node-a",
    }]);
  });

  it("does not deliver a rejected registered message and continues processing", async () => {
    const onMessage = vi.fn();
    const onHandlerError = vi.fn();
    const handler = vi.fn(async (_message: Probe, peerId: string) => {
      if (peerId !== "allowed-peer") throw new Error("not authorized");
    });
    const client = track(createFriendzClient<Probe>({
      getNode: async () => { throw new Error("unused"); },
      localNodeId: "node-b",
      localUsername: "bob",
      additionalKinds: [{ ...PROBE, handle: handler }],
      onMessage,
      onHandlerError,
    }));
    const input = new TextEncoder().encode(JSON.stringify({
      type: "registry-probe", v: 1, text: "hello",
    }));
    client.handleIncomingStream(createInboundStream("untrusted-peer", [input], []));
    client.handleIncomingStream(createInboundStream("allowed-peer", [input], []));
    await flush();
    expect(handler).toHaveBeenCalledTimes(2);
    expect(onHandlerError).toHaveBeenCalledWith(expect.any(Error), "untrusted-peer");
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onMessage).toHaveBeenCalledWith(
      { kind: "core", message: { type: "registry-probe", v: 1, text: "hello" } },
      "allowed-peer",
    );
  });

  it("replies to a registered request with an unsupported version", async () => {
    const writes: Uint8Array[] = [];
    const onUnsupported = vi.fn();
    const handle = vi.fn();
    const client = track(createFriendzClient<Probe>({
      getNode: async () => { throw new Error("unused"); },
      localNodeId: "node-b",
      localUsername: "bob",
      additionalKinds: [{ ...PROBE, handle }],
      onUnsupported,
    }));
    const input = new TextEncoder().encode(JSON.stringify({
      type: "registry-probe", v: 2, text: "hello",
    }));
    client.handleIncomingStream(createInboundStream("node-a", [input], writes));
    await flush();
    expect(onUnsupported).toHaveBeenCalledOnce();
    expect(handle).not.toHaveBeenCalled();
    expect(JSON.parse(new TextDecoder().decode(writes[0]))).toMatchObject({
      type: "error", code: "unsupported",
    });
  });

  it("delivers a message sent from an opened stream to the accepting side", async () => {
    const { streamA, streamB } = createDuplexPair("node-a", "node-b");

    const received: Array<{ message: FriendzMessage; fromNodeId: string }> = [];
    const nodeB = track(
      createFriendzClient({
        getNode: async () => {
          throw new Error("node B never opens outbound in this test");
        },
        localNodeId: "node-b",
        localUsername: "bob",
        onMessage: (message, fromNodeId) => received.push({ message, fromNodeId }),
      }),
    );
    nodeB.handleIncomingStream(streamB);

    const nodeA = track(
      createFriendzClient({
        getNode: async () => ({
          node_id: () => "node-a",
          open_bi: async () => streamA,
        }),
        localNodeId: "node-a",
        localUsername: "alice",
      }),
    );

    await nodeA.sendMessage("node-b", {
      kind: "core",
      message: {
        type: "knock-request",
        v: 1,
        knockId: "k1",
        nodeId: "node-a",
        message: "hi",
        scope: { kind: "browse" },
      },
    });
    await flush();

    expect(received).toHaveLength(1);
    expect(received[0]!.fromNodeId).toBe("node-a");
    expect(received[0]!.message).toMatchObject({
      kind: "core",
      message: { type: "knock-request", knockId: "k1" },
    });
  });

  it("reuses an already-open stream instead of opening a new one", async () => {
    const { streamA, streamB } = createDuplexPair("node-a", "node-b");
    const nodeB = track(
      createFriendzClient({
        getNode: async () => {
          throw new Error("unused");
        },
        localNodeId: "node-b",
        localUsername: "bob",
      }),
    );
    nodeB.handleIncomingStream(streamB);

    let opens = 0;
    const nodeA = track(
      createFriendzClient({
        getNode: async () => ({
          node_id: () => "node-a",
          open_bi: async () => {
            opens += 1;
            return streamA;
          },
        }),
        localNodeId: "node-a",
        localUsername: "alice",
      }),
    );

    const msg: FriendzMessage = {
      kind: "core",
      message: { type: "offline-announcement", v: 1, nodeId: "node-a" },
    };
    await nodeA.sendMessage("node-b", msg);
    await nodeA.sendMessage("node-b", msg);
    expect(opens).toBe(1);
  });

  it("marks a peer online on receiving a heartbeat and fires onPeerBecameOnline once", async () => {
    const { streamA, streamB } = createDuplexPair("node-a", "node-b");
    const becameOnline: string[] = [];
    const nodeB = track(
      createFriendzClient({
        getNode: async () => {
          throw new Error("unused");
        },
        localNodeId: "node-b",
        localUsername: "bob",
        onPeerBecameOnline: (nodeId) => becameOnline.push(nodeId),
      }),
    );
    nodeB.handleIncomingStream(streamB);

    const nodeA = track(
      createFriendzClient({
        getNode: async () => ({
          node_id: () => "node-a",
          open_bi: async () => streamA,
        }),
        localNodeId: "node-a",
        localUsername: "alice",
      }),
    );

    expect(nodeB.isOnline("node-a")).toBe(false);
    await nodeA.sendMessage("node-a", {
      kind: "core",
      message: { type: "heartbeat", v: 1, nodeId: "node-a", username: "alice" },
    });
    await flush();

    expect(nodeB.isOnline("node-a")).toBe(true);
    expect(nodeB.getOnlinePeers()).toEqual(["node-a"]);
    expect(becameOnline).toEqual(["node-a"]);
  });

  it("marks a peer offline on an explicit offline-announcement", async () => {
    const { streamA, streamB } = createDuplexPair("node-a", "node-b");
    const wentOffline: string[] = [];
    const nodeB = track(
      createFriendzClient({
        getNode: async () => {
          throw new Error("unused");
        },
        localNodeId: "node-b",
        localUsername: "bob",
        onPeerWentOffline: (nodeId) => wentOffline.push(nodeId),
      }),
    );
    nodeB.handleIncomingStream(streamB);

    const nodeA = track(
      createFriendzClient({
        getNode: async () => ({
          node_id: () => "node-a",
          open_bi: async () => streamA,
        }),
        localNodeId: "node-a",
        localUsername: "alice",
      }),
    );

    await nodeA.sendMessage("node-a", {
      kind: "core",
      message: { type: "heartbeat", v: 1, nodeId: "node-a", username: "alice" },
    });
    await flush();
    expect(nodeB.isOnline("node-a")).toBe(true);

    await nodeA.sendMessage("node-a", {
      kind: "core",
      message: { type: "offline-announcement", v: 1, nodeId: "node-a" },
    });
    await flush();

    expect(nodeB.isOnline("node-a")).toBe(false);
    expect(wentOffline).toEqual(["node-a"]);
  });

  it("calls onDecodeError instead of throwing when a peer sends garbage bytes", async () => {
    const { streamA, streamB } = createDuplexPair("node-a", "node-b");
    const errors: unknown[] = [];
    const nodeB = track(
      createFriendzClient({
        getNode: async () => {
          throw new Error("unused");
        },
        localNodeId: "node-b",
        localUsername: "bob",
        onDecodeError: (error) => errors.push(error),
      }),
    );
    nodeB.handleIncomingStream(streamB);

    await streamA.write_message(new TextEncoder().encode("not json"));
    await flush();

    expect(errors).toHaveLength(1);
  });

  it("counts unknown notifications without replying or delivering them", async () => {
    const writes: Uint8Array[] = [];
    const received: FriendzMessage[] = [];
    const events: Array<{ firstOccurrence: boolean }> = [];
    const client = track(
      createFriendzClient({
        getNode: async () => {
          throw new Error("unused");
        },
        localNodeId: "node-b",
        localUsername: "bob",
        onMessage: (message) => received.push(message),
        onUnsupported: (event) => events.push({ firstOccurrence: event.firstOccurrence }),
      }),
    );
    client.handleIncomingStream(
      createInboundStream(
        "node-a",
        [
          new TextEncoder().encode('{"type":"teleport"}'),
          new TextEncoder().encode('{"type":"teleport"}'),
        ],
        writes,
      ),
    );
    await flush();

    expect(client.unsupportedTotal()).toBe(2);
    expect(client.unsupportedCounts()).toEqual([
      { peerNodeId: "node-a", messageType: "teleport", count: 2 },
    ]);
    expect(events).toEqual([{ firstOccurrence: true }, { firstOccurrence: false }]);
    expect(received).toEqual([]);
    expect(writes).toEqual([]);
  });

  it("replies to unknown request types with an unsupported error", async () => {
    const writes: Uint8Array[] = [];
    const client = track(
      createFriendzClient({
        getNode: async () => {
          throw new Error("unused");
        },
        localNodeId: "node-b",
        localUsername: "bob",
      }),
    );
    client.handleIncomingStream(
      createInboundStream(
        "node-a",
        [new TextEncoder().encode('{"type":"teleport-request"}')],
        writes,
      ),
    );
    await flush();

    expect(writes).toHaveLength(1);
    expect(JSON.parse(new TextDecoder().decode(writes[0]))).toEqual({
      type: "error",
      v: 1,
      code: "unsupported",
      message: 'unknown friendz message type "teleport-request"',
    });
  });

  it("does not mark a peer online for a future-version heartbeat", async () => {
    const writes: Uint8Array[] = [];
    const received: FriendzMessage[] = [];
    const client = track(
      createFriendzClient({
        getNode: async () => {
          throw new Error("unused");
        },
        localNodeId: "node-b",
        localUsername: "bob",
        onMessage: (message) => received.push(message),
      }),
    );
    client.handleIncomingStream(
      createInboundStream(
        "node-a",
        [
          new TextEncoder().encode(
            '{"type":"heartbeat","v":2,"nodeId":"node-a","username":"alice"}',
          ),
        ],
        writes,
      ),
    );
    await flush();

    expect(client.isOnline("node-a")).toBe(false);
    expect(client.unsupportedTotal()).toBe(1);
    expect(received).toEqual([]);
    expect(writes).toEqual([]);
  });

  it("counts and delivers a digest after dropping unknown-scope entries", async () => {
    const writes: Uint8Array[] = [];
    const received: FriendzMessage[] = [];
    const dropped: number[] = [];
    const client = track(
      createFriendzClient({
        getNode: async () => {
          throw new Error("unused");
        },
        localNodeId: "node-b",
        localUsername: "bob",
        onMessage: (message) => received.push(message),
        onDroppedEntries: (event) => dropped.push(event.droppedEntries),
      }),
    );
    client.handleIncomingStream(
      createInboundStream(
        "node-a",
        [
          new TextEncoder().encode(
            JSON.stringify({
              type: "gossip-digest",
              v: 1,
              pendingKnocks: [
                {
                  knockId: "bad",
                  nodeId: "node-a",
                  message: "bad",
                  scope: { kind: "teleport" },
                  knockedAt: "2026-01-01T00:00:00Z",
                },
                {
                  knockId: "good",
                  nodeId: "node-a",
                  message: "good",
                  scope: { kind: "browse" },
                  knockedAt: "2026-01-01T00:00:00Z",
                },
              ],
            }),
          ),
        ],
        writes,
      ),
    );
    await flush();

    expect(client.droppedEntryCounts()).toEqual([
      { peerNodeId: "node-a", messageType: "gossip-digest", count: 1 },
    ]);
    expect(dropped).toEqual([1]);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      kind: "core",
      message: { type: "gossip-digest", pendingKnocks: [{ knockId: "good" }] },
    });
    expect(writes).toEqual([]);
  });

  it("startHeartbeat sends an immediate heartbeat and stopHeartbeat halts further ticks", async () => {
    vi.useFakeTimers();
    const { streamA, streamB } = createDuplexPair("node-a", "node-b");
    const received: FriendzMessage[] = [];
    const nodeB = track(
      createFriendzClient({
        getNode: async () => {
          throw new Error("unused");
        },
        localNodeId: "node-b",
        localUsername: "bob",
        onMessage: (message) => received.push(message),
      }),
    );
    nodeB.handleIncomingStream(streamB);

    const nodeA = track(
      createFriendzClient({
        getNode: async () => ({
          node_id: () => "node-a",
          open_bi: async () => streamA,
        }),
        localNodeId: "node-a",
        localUsername: "alice",
        heartbeatIntervalMs: 1000,
      }),
    );

    nodeA.startHeartbeat(() => ["node-b"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(received).toHaveLength(1);

    nodeA.stopHeartbeat();
    await vi.advanceTimersByTimeAsync(5000);
    expect(received).toHaveLength(1);
  });

  it("destroy() closes streams and clears online state without throwing", async () => {
    const { streamA, streamB } = createDuplexPair("node-a", "node-b");
    const nodeB = createFriendzClient({
      getNode: async () => {
        throw new Error("unused");
      },
      localNodeId: "node-b",
      localUsername: "bob",
    });
    nodeB.handleIncomingStream(streamB);

    const nodeA = createFriendzClient({
      getNode: async () => ({
        node_id: () => "node-a",
        open_bi: async () => streamA,
      }),
      localNodeId: "node-a",
      localUsername: "alice",
    });

    await nodeA.sendMessage("node-a", {
      kind: "core",
      message: { type: "heartbeat", v: 1, nodeId: "node-a", username: "alice" },
    });
    await flush();
    expect(nodeB.isOnline("node-a")).toBe(true);

    expect(() => nodeA.destroy()).not.toThrow();
    expect(() => nodeB.destroy()).not.toThrow();
    expect(nodeB.getOnlinePeers()).toEqual([]);
  });
});
