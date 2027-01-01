import { expect, it, vi } from "vitest";
import { parsePeerKey } from "../../identity/index.js";
import type { Stream, Transport } from "../../transport/ports.js";
import { createManualClock } from "./clock.js";
import { createLoopbackNetwork, withinWallTime } from "./loopback.js";

function key(char: string) {
  const parsed = parsePeerKey(`ed25519-v1:${char.repeat(64)}`);
  if (!parsed.ok) throw new Error("invalid test peer key");
  return parsed.peer_key;
}

function setup() {
  const clock = createManualClock();
  const network = createLoopbackNetwork({ clock });
  return { clock, network, a: network.transportFor(key("a")), b: network.transportFor(key("b")) };
}

async function dial(from: Transport, to: Transport): Promise<Stream> {
  const result = await from.dial(to.self);
  if (!result.ok) throw new Error(`dial failed: ${result.error.kind}`);
  return result.stream;
}

it("delivers ordered frames in both directions and settles async replies without firing timers", async () => {
  const { clock, network, a, b } = setup();
  const timer = vi.fn();
  clock.schedule(clock.now(), timer);
  const seen: number[] = [];
  b.onStream(async (from, stream) => {
    expect(from).toBe(a.self);
    for await (const frame of stream.frames()) {
      seen.push(frame[0]);
      await Promise.resolve();
      await stream.send(Uint8Array.of(frame[0] + 10));
      if (seen.length === 2) {
        stream.close();
        break;
      }
    }
  });

  const stream = await dial(a, b);
  const bytes = Uint8Array.of(1);
  const first = stream.send(bytes);
  bytes[0] = 99;
  const second = stream.send(Uint8Array.of(2));
  expect(seen).toEqual([]);
  await network.settle();
  await Promise.all([first, second]);
  expect(seen).toEqual([1, 2]);
  const replies: number[] = [];
  for await (const reply of stream.frames()) replies.push(reply[0]);
  expect(replies).toEqual([11, 12]);
  expect(timer).not.toHaveBeenCalled();
  expect(clock.pendingCount()).toBe(1);
});

it("keeps independent handler registrations and their frame readers", async () => {
  const { network, a, b } = setup();
  const handle = vi.fn(async (_from, stream: Stream) => {
    for await (const frame of stream.frames()) {
      expect(frame).toEqual(Uint8Array.of(3));
      return;
    }
    throw new Error("missing frame");
  });
  const cancel = b.onStream(handle);
  b.onStream(handle);
  const stream = await dial(a, b);
  await stream.send(Uint8Array.of(3));
  await network.settle();
  expect(handle).toHaveBeenCalledTimes(2);
  stream.close();

  cancel();
  cancel();
  const next = await dial(a, b);
  await next.send(Uint8Array.of(3));
  await network.settle();
  expect(handle).toHaveBeenCalledTimes(3);
  next.close();
});

it("fails unreachable dials and closes waiting readers at both ends on disconnect", async () => {
  const { network, a, b } = setup();
  const unreachable = { ok: false, error: { kind: "unreachable" } };
  expect(await a.dial(b.self)).toEqual(unreachable);
  const ended = vi.fn();
  b.onStream(async (_from, stream) => {
    const reader = stream.frames()[Symbol.asyncIterator]();
    ended((await reader.next()).done);
  });
  const stream = await dial(a, b);
  const reader = stream.frames()[Symbol.asyncIterator]();
  const done = reader.next();

  network.setOnline(a.self, false);
  expect((await done).done).toBe(true);
  await network.settle();
  expect(ended).toHaveBeenCalledWith(true);
  expect(await a.dial(b.self)).toEqual(unreachable);
  network.setOnline(a.self, true);
  network.setOnline(b.self, false);
  expect(await a.dial(b.self)).toEqual(unreachable);
  await expect(stream.send(Uint8Array.of(1))).rejects.toThrow("closed");
});

it("reports transport status changes to subscribers", () => {
  const { network, a } = setup();
  const changes: string[] = [];
  const unsubscribe = a.subscribeStatus?.(status => changes.push(status));
  expect(a.status?.()).toBe("online");

  network.setConnectionStatus(a.self, "connecting");
  expect(a.status?.()).toBe("connecting");
  network.setConnectionStatus(a.self, "offline");
  expect(a.status?.()).toBe("offline");
  network.setConnectionStatus(a.self, "online");
  expect(changes).toEqual(["connecting", "offline", "online"]);

  unsubscribe?.();
  network.setConnectionStatus(a.self, "offline");
  expect(changes).toEqual(["connecting", "offline", "online"]);
});

it("reports async failures from handlers spawned by a handler", async () => {
  const { network, a, b } = setup();
  const failure = new Error("handler failed");
  a.onStream(async (_from, stream) => {
    await Promise.resolve();
    stream.close();
    throw failure;
  });
  b.onStream(async (_from, stream) => {
    await Promise.resolve();
    await dial(b, a);
    stream.close();
  });
  await dial(a, b);
  await expect(network.settle()).rejects.toBe(failure);
  await expect(network.settle()).resolves.toBeUndefined();
});

it("bounds settle by wall time even when the test fakes timers", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const started = performance.now();
    const replied = new Promise<string>((resolve) => process.nextTick(resolve, "reply"));
    await expect(withinWallTime(1_000, replied, () => "late")).resolves.toBe("reply");
    await expect(withinWallTime(30, new Promise(() => {}), () => "still waiting")).rejects.toThrow("still waiting");
    expect(performance.now() - started).toBeGreaterThanOrEqual(25);
  } finally {
    vi.useRealTimers();
  }
});
