import { describe, expect, it, vi } from "vitest";
import { parsePeerKey } from "../identity/foundation/peer-key.js";
import type { PeerKey } from "../identity/foundation/types.js";
import type { MiddenNodeLike, MiddenStreamLike } from "./midden-stream.js";
import { createMiddenTransport } from "./midden-transport.js";
import { peerKeyFromNodeId } from "./node-key.js";
import type { Stream } from "./ports.js";

class Queue<T> {
  private items: T[] = [];
  private waiters: ((item: T) => void)[] = [];

  push(item: T): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter(item);
    else this.items.push(item);
  }

  take(): Promise<T> {
    if (this.items.length) return Promise.resolve(this.items.shift() as T);
    return new Promise(resolve => this.waiters.push(resolve));
  }
}

class FakeStream implements MiddenStreamLike {
  readonly incoming = new Queue<Uint8Array | null>();
  remote!: FakeStream;
  closed = false;

  constructor(private readonly peer: string, private readonly protocol: string) {}
  peer_node_id(): string { return this.peer; }
  alpn(): string { return this.protocol; }
  async write_message(data: Uint8Array): Promise<void> {
    if (this.closed) throw new Error("stream closed");
    this.remote.incoming.push(data.slice());
  }
  read_message(): Promise<Uint8Array | null> { return this.incoming.take(); }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.incoming.push(null);
    this.remote.incoming.push(null);
  }
}

class FakeNode implements MiddenNodeLike {
  readonly incoming = new Queue<FakeStream | null>();
  remote!: FakeNode;
  lastAddress = "";
  lastStream?: FakeStream;
  freeCalls = 0;

  constructor(readonly id: string) {}
  node_id(): string { return this.id; }
  async open_bi(address: string, alpn: string): Promise<FakeStream> {
    this.lastAddress = address;
    const local = new FakeStream(this.remote.id, alpn);
    const remote = new FakeStream(this.id, alpn);
    local.remote = remote;
    remote.remote = local;
    this.lastStream = local;
    this.remote.incoming.push(remote);
    return local;
  }
  accept(): Promise<FakeStream | null> { return this.incoming.take(); }
  free(): void {
    this.freeCalls++;
    this.incoming.push(null);
  }
}

function pair() {
  const a = new FakeNode("ab".repeat(32));
  const b = new FakeNode("cd".repeat(32));
  a.remote = b;
  b.remote = a;
  const keyA = peerKeyFromNodeId(a.id);
  const keyB = peerKeyFromNodeId(b.id);
  if (!keyA || !keyB) throw new Error("invalid test nodes");
  return { a, b, keyA, keyB };
}

function unknownKey(): PeerKey {
  const parsed = parsePeerKey("future-v1:abcd");
  if (!parsed.ok) throw new Error("invalid test key");
  return parsed.peer_key;
}

describe("midden transport", () => {
  it("does not let four stalled peers delay a reachable peer", async () => {
    const { a, b, keyA, keyB } = pair();
    const transport = createMiddenTransport({ node: a, self: keyA });
    let fail!: () => void;
    const blocked = new Promise<never>((_, reject) => { fail = () => reject(new Error("unreachable")); });
    const original = a.open_bi.bind(a);
    const open = vi.spyOn(a, "open_bi").mockImplementation((address, alpn) =>
      address === b.id ? original(address, alpn) : blocked);
    const stalled = ["11", "22", "33", "44"].map(byte => {
      const peer = peerKeyFromNodeId(byte.repeat(32));
      if (!peer) throw new Error("invalid test peer");
      return peer;
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "performance"] });
    const dials = stalled.map(peer => transport.dial(peer));
    try {
      const reachable = transport.dial(keyB);
      await vi.advanceTimersByTimeAsync(500);
      expect(open).toHaveBeenCalledTimes(5);
      expect(await reachable).toMatchObject({ ok: true });
    } finally {
      fail();
      await vi.runAllTimersAsync();
      await Promise.all(dials);
      vi.useRealTimers();
      await transport.shutdown?.();
    }
  });

  it("reports startup, online and stopped connection status", async () => {
    const { b, keyB } = pair();
    const receiver = createMiddenTransport({ node: b, self: keyB });
    const changes: string[] = [];
    receiver.subscribeStatus?.(status => changes.push(status));
    expect(receiver.status?.()).toBe("connecting");

    const cancel = receiver.onStream(() => undefined);
    expect(receiver.status?.()).toBe("online");
    cancel();
    expect(receiver.status?.()).toBe("offline");
    expect(changes).toEqual(["online", "offline"]);
    b.incoming.push(null);
  });

  it("frees the node on idempotent shutdown with an accept pending", async () => {
    const { a, keyA } = pair();
    const transport = createMiddenTransport({ node: a, self: keyA });
    transport.onStream(() => undefined);

    await transport.shutdown?.();
    await transport.shutdown?.();

    expect(a.freeCalls).toBe(1);
    expect(transport.status?.()).toBe("offline");
  });

  it("waits for endpoint shutdown before freeing the node", async () => {
    const { a, keyA } = pair();
    let finish!: () => void;
    const endpointClosed = new Promise<void>(resolve => { finish = resolve; });
    const close = vi.fn(() => endpointClosed);
    Object.assign(a, { shutdown: close });
    const transport = createMiddenTransport({ node: a, self: keyA });
    const closing = transport.shutdown?.();
    const again = transport.shutdown?.();
    expect(close).toHaveBeenCalledTimes(1);
    expect(a.freeCalls).toBe(0);
    finish();
    await Promise.all([closing, again]);
    expect(a.freeCalls).toBe(1);
  });

  it("closes on page exit but not when the page enters the back-forward cache", async () => {
    const window = new EventTarget();
    vi.stubGlobal("window", window);
    try {
      const { a, keyA } = pair();
      const close = vi.fn(async () => {});
      Object.assign(a, { shutdown: close });
      const transport = createMiddenTransport({ node: a, self: keyA });
      const cached = new Event("pagehide");
      Object.defineProperty(cached, "persisted", { value: true });
      window.dispatchEvent(cached);
      expect(close).not.toHaveBeenCalled();
      window.dispatchEvent(new Event("pagehide"));
      await transport.shutdown?.();
      expect(close).toHaveBeenCalledTimes(1);
      expect(a.freeCalls).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("authenticates the sender and exchanges message frames in both directions", async () => {
    const { a, b, keyA, keyB } = pair();
    const hint = JSON.stringify({ id: b.id, addrs: [] });
    const sender = createMiddenTransport({ node: a, self: keyA, book: { lookup: () => hint } });
    const receiver = createMiddenTransport({ node: b, self: keyB });
    let received: { from: PeerKey; stream: Stream } | undefined;
    const cancel = receiver.onStream((from, stream) => { received = { from, stream }; });
    const dialed = await sender.dial(keyB);
    if (!dialed.ok) throw new Error(dialed.error.detail);
    await vi.waitFor(() => expect(received).toBeDefined());
    if (!received) throw new Error("missing incoming stream");
    expect(received.from).toBe(keyA);
    expect(a.lastAddress).toBe(hint);

    const inbound = received.stream.frames()[Symbol.asyncIterator]();
    const outbound = dialed.stream.frames()[Symbol.asyncIterator]();
    await dialed.stream.send(new Uint8Array([1, 2]));
    await received.stream.send(new Uint8Array([3, 4]));
    expect((await inbound.next()).value).toEqual(new Uint8Array([1, 2]));
    expect((await outbound.next()).value).toEqual(new Uint8Array([3, 4]));
    dialed.stream.close();
    expect((await inbound.next()).done).toBe(true);
    cancel();
    b.incoming.push(null);
  });

  it("refuses unknown keys and mismatched local keys", async () => {
    const { a, keyA, keyB } = pair();
    const unknown = unknownKey();
    expect(() => createMiddenTransport({ node: a, self: unknown })).toThrow("unsupported device key");
    expect(() => createMiddenTransport({ node: a, self: keyB })).toThrow("device key does not match");
    const transport = createMiddenTransport({ node: a, self: keyA });
    expect(await transport.dial(unknown)).toMatchObject({ ok: false, error: { kind: "refused" } });
    expect(a.lastAddress).toBe("");
  });

  it("closes wrong ALPNs and unmappable node ids, counting the latter", async () => {
    const { a, b, keyB } = pair();
    const receiver = createMiddenTransport({ node: b, self: keyB });
    const handler = vi.fn();
    const cancel = receiver.onStream(handler);
    const wrongAlpn = await a.open_bi(b.id, "other/1");
    const badIdNode = new FakeNode("not-a-node-id");
    badIdNode.remote = b;
    const badId = await badIdNode.open_bi(b.id, "haruspex/1");
    await vi.waitFor(() => expect(receiver.unmappableNodeIds).toBe(1));
    expect(wrongAlpn.remote.closed).toBe(true);
    expect(badId.remote.closed).toBe(true);
    expect(handler).not.toHaveBeenCalled();
    cancel();
    b.incoming.push(null);
  });

  it("closes an in-flight accept after cancel and can register again", async () => {
    const { a, b, keyB } = pair();
    const receiver = createMiddenTransport({ node: b, self: keyB });
    const handler = vi.fn();
    const cancel = receiver.onStream(handler);
    cancel();
    cancel();
    const stale = await a.open_bi(b.id, "haruspex/1");
    await vi.waitFor(() => expect(stale.remote.closed).toBe(true));
    expect(handler).not.toHaveBeenCalled();
    const nextCancel = receiver.onStream(handler);
    await a.open_bi(b.id, "haruspex/1");
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    nextCancel();
    b.incoming.push(null);
  });

  it("hands an in-flight accept to a replacement handler without dropping a stream", async () => {
    const { a, b, keyB } = pair();
    const receiver = createMiddenTransport({ node: b, self: keyB });
    const first = vi.fn();
    const second = vi.fn();
    receiver.onStream(first)();
    const cancel = receiver.onStream(second);
    const stream = await a.open_bi(b.id, "haruspex/1");
    await vi.waitFor(() => expect(second).toHaveBeenCalledTimes(1));
    expect(first).not.toHaveBeenCalled();
    expect(stream.remote.closed).toBe(false);
    cancel();
    b.incoming.push(null);
  });

  it("accepts other streams while an asynchronous handler is busy", async () => {
    const { a, b, keyB } = pair();
    const receiver = createMiddenTransport({ node: b, self: keyB });
    let finish!: () => void;
    const blocked = new Promise<void>(resolve => { finish = resolve; });
    const handler = vi.fn(async () => blocked);
    const cancel = receiver.onStream(handler);
    await a.open_bi(b.id, "haruspex/1");
    await a.open_bi(b.id, "haruspex/1");
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(2));
    finish();
    cancel();
    b.incoming.push(null);
  });

  it("stops the accept loop when the endpoint closes", async () => {
    const { b, keyB } = pair();
    const receiver = createMiddenTransport({ node: b, self: keyB });
    const handler = vi.fn();
    const cancel = receiver.onStream(handler);
    b.incoming.push(null);
    await new Promise(resolve => setTimeout(resolve, 0));
    cancel();
    expect(() => receiver.onStream(handler)).toThrow("accept loop has ended");
  });

  it("refuses an address-book hint that reaches a different peer", async () => {
    const { a, keyA } = pair();
    const other = peerKeyFromNodeId("ef".repeat(32));
    if (!other) throw new Error("invalid test key");
    const sender = createMiddenTransport({ node: a, self: keyA, book: { lookup: () => "wrong address" } });
    expect(await sender.dial(other)).toMatchObject({ ok: false, error: { kind: "refused" } });
    expect(a.lastStream?.closed).toBe(true);
  });

  it("maps dial failures and enforces the configured frame limit", async () => {
    const { a, b, keyA, keyB } = pair();
    const sender = createMiddenTransport({ node: a, self: keyA, maxMessageBytes: 2 });
    const dialed = await sender.dial(keyB);
    if (!dialed.ok) throw new Error(dialed.error.detail);
    expect(a.lastAddress).toBe(b.id);
    await expect(dialed.stream.send(new Uint8Array(3))).rejects.toMatchObject({ code: "too_large" });
    dialed.stream.close();
    a.open_bi = async () => { throw new Error("connect timed out"); };
    expect(await sender.dial(keyB)).toMatchObject({ ok: false, error: { kind: "timeout" } });
    a.open_bi = async () => { throw new Error("connection refused"); };
    expect(await sender.dial(keyB)).toMatchObject({ ok: false, error: { kind: "refused" } });
    a.open_bi = async () => { throw new Error("unavailable"); };
    expect(await sender.dial(keyB)).toMatchObject({ ok: false, error: { kind: "unreachable" } });
    a.open_bi = async () => {
      const error = new Error("pool capacity reached");
      error.name = "MiddenPoolBusy";
      throw error;
    };
    expect(await sender.dial(keyB)).toMatchObject({ ok: false, error: { kind: "busy" } });
  });
});
