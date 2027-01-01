import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_MESSAGE_BYTES,
  acceptMiddenStream,
  openMiddenStream,
} from "./midden-stream.js";
import type { MiddenNodeLike, MiddenStreamLike } from "./midden-stream.js";

type StreamOverrides = Partial<MiddenStreamLike>;

function makeStream(overrides: StreamOverrides = {}): MiddenStreamLike {
  return {
    peer_node_id: () => "peer-id",
    alpn: () => "app/1",
    write_message: async () => {},
    read_message: async () => null,
    close: () => {},
    ...overrides,
  };
}

function makeNode(
  stream: MiddenStreamLike | null,
  overrides: Partial<MiddenNodeLike> = {},
): MiddenNodeLike {
  return {
    open_bi: async () => {
      if (stream === null) throw new Error("no outbound stream");
      return stream;
    },
    accept: async () => stream,
    ...overrides,
  };
}

describe("midden stream wrapper", () => {
  it("opens on the requested peer and alpn and exposes stream identity", async () => {
    const calls: string[] = [];
    const stream = makeStream({
      peer_node_id: () => "remote-node",
      alpn: () => "device-link/1",
    });
    const node = makeNode(stream, {
      open_bi: async (peerAddr, alpn) => {
        calls.push(peerAddr, alpn);
        return stream;
      },
    });

    const opened = await openMiddenStream(node, "a".repeat(64), "device-link/1");

    expect(calls).toEqual(["a".repeat(64), "device-link/1"]);
    expect(opened.peerNodeId).toBe("remote-node");
    expect(opened.alpn).toBe("device-link/1");
  });

  it("sends and receives one message and returns null for clean peer close", async () => {
    const payload = new Uint8Array([1, 2, 3]);
    const written: Uint8Array[] = [];
    let readMessage: Uint8Array | null = payload;
    const stream = makeStream({
      write_message: async (data) => {
        written.push(data);
      },
      read_message: async () => readMessage,
    });
    const wrapped = await openMiddenStream(makeNode(stream), "peer", "app/1");

    await wrapped.send(payload);
    expect(written).toEqual([payload]);
    expect(written[0]).toBe(payload);
    expect(await wrapped.receive()).toBe(payload);
    readMessage = null;
    expect(await wrapped.receive()).toBeNull();
  });

  it("loops messages in both directions over paired streams", async () => {
    const aToB: Uint8Array[] = [];
    const bToA: Uint8Array[] = [];
    const aStream = makeStream({
      write_message: async (data) => {
        aToB.push(data);
      },
      read_message: async () => bToA.shift() ?? null,
    });
    const bStream = makeStream({
      write_message: async (data) => {
        bToA.push(data);
      },
      read_message: async () => aToB.shift() ?? null,
    });
    const a = await openMiddenStream(makeNode(aStream), "b", "app/1");
    const b = await openMiddenStream(makeNode(bStream), "a", "app/1");
    const fromA = new Uint8Array([1, 4]);
    const fromB = new Uint8Array([2, 5]);

    await a.send(fromA);
    expect(await b.receive()).toEqual(fromA);
    await b.send(fromB);
    expect(await a.receive()).toEqual(fromB);
  });

  it("serializes concurrent sends and receives in call order", async () => {
    let sendInFlight = 0;
    let maxSendInFlight = 0;
    const written: number[] = [];
    const reads = [new Uint8Array([1]), new Uint8Array([2])];
    let receiveInFlight = 0;
    let maxReceiveInFlight = 0;
    const stream = makeStream({
      write_message: async (data) => {
        sendInFlight += 1;
        maxSendInFlight = Math.max(maxSendInFlight, sendInFlight);
        await new Promise((resolve) => setTimeout(resolve, 0));
        written.push(data[0] ?? 0);
        sendInFlight -= 1;
      },
      read_message: async () => {
        receiveInFlight += 1;
        maxReceiveInFlight = Math.max(maxReceiveInFlight, receiveInFlight);
        await new Promise((resolve) => setTimeout(resolve, 0));
        const message = reads.shift() ?? null;
        receiveInFlight -= 1;
        return message;
      },
    });
    const wrapped = await openMiddenStream(makeNode(stream), "peer", "app/1");

    await Promise.all([
      wrapped.send(new Uint8Array([1])),
      wrapped.send(new Uint8Array([2])),
      wrapped.send(new Uint8Array([3])),
    ]);
    expect(maxSendInFlight).toBe(1);
    expect(written).toEqual([1, 2, 3]);

    const received = await Promise.all([wrapped.receive(), wrapped.receive()]);
    expect(maxReceiveInFlight).toBe(1);
    expect(received).toEqual([new Uint8Array([1]), new Uint8Array([2])]);
  });

  it("enforces default and configured message size limits", async () => {
    let writeCount = 0;
    let readMessage: Uint8Array | null = null;
    const stream = makeStream({
      write_message: async () => {
        writeCount += 1;
      },
      read_message: async () => readMessage,
    });
    const wrapped = await openMiddenStream(makeNode(stream), "peer", "app/1");

    await expect(wrapped.send(new Uint8Array(DEFAULT_MAX_MESSAGE_BYTES + 1)))
      .rejects.toMatchObject({ code: "too_large" });
    expect(writeCount).toBe(0);

    const limited = await openMiddenStream(makeNode(stream), "peer", "app/1", { maxMessageBytes: 4 });
    await limited.send(new Uint8Array(4));
    expect(writeCount).toBe(1);
    await expect(limited.send(new Uint8Array(5))).rejects.toMatchObject({ code: "too_large" });
    readMessage = new Uint8Array(5);
    await expect(limited.receive()).rejects.toMatchObject({ code: "too_large" });
  });

  it("maps read and write failures and continues the send queue", async () => {
    const original = new Error("boom");
    let shouldFail = true;
    const stream = makeStream({
      write_message: async () => {
        if (shouldFail) {
          shouldFail = false;
          throw original;
        }
      },
      read_message: async () => {
        throw new Error("read broke");
      },
    });
    const wrapped = await openMiddenStream(makeNode(stream), "peer", "app/1");

    await expect(wrapped.send(new Uint8Array([1]))).rejects.toMatchObject({
      code: "write_failed",
      message: "boom",
      cause: original,
    });
    await expect(wrapped.send(new Uint8Array([2]))).resolves.toBeUndefined();
    await expect(wrapped.receive()).rejects.toMatchObject({ code: "read_failed", message: "read broke" });

    const unexpected = makeStream({
      read_message: async () => "not bytes" as unknown as Uint8Array,
    });
    await expect((await openMiddenStream(makeNode(unexpected), "peer", "app/1")).receive())
      .rejects.toMatchObject({ code: "read_failed", message: "unexpected message type" });
  });

  it("maps an open_bi rejection to dial_failed", async () => {
    const node = makeNode(null, {
      open_bi: async () => {
        throw new Error("connect timed out");
      },
    });

    await expect(openMiddenStream(node, "peer", "app/1")).rejects.toMatchObject({
      code: "dial_failed",
      message: "connect timed out",
    });
  });

  it("accepts null and streams and maps accept failures", async () => {
    const stream = makeStream();
    const noStreamNode = makeNode(null, { accept: async () => null });
    const streamNode = makeNode(stream);
    const failingNode = makeNode(null, {
      accept: async () => {
        throw new Error("accept broke");
      },
    });

    expect(await acceptMiddenStream(noStreamNode)).toBeNull();
    const accepted = await acceptMiddenStream(streamNode);
    expect(accepted).not.toBeNull();
    expect(accepted?.peerNodeId).toBe("peer-id");
    await expect(acceptMiddenStream(failingNode)).rejects.toMatchObject({
      code: "accept_failed",
      message: "accept broke",
    });
  });

  it("closes once, rejects later operations, and swallows close errors", async () => {
    let closeCount = 0;
    const stream = makeStream({
      close: () => {
        closeCount += 1;
        throw new Error("close broke");
      },
    });
    const wrapped = await openMiddenStream(makeNode(stream), "peer", "app/1");

    expect(() => {
      wrapped.close();
      wrapped.close();
    }).not.toThrow();
    expect(closeCount).toBe(1);
    await expect(wrapped.send(new Uint8Array())).rejects.toMatchObject({ code: "closed" });
    await expect(wrapped.receive()).rejects.toMatchObject({ code: "closed" });
  });
});
