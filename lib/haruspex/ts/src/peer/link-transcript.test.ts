import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { importLinkBundle } from "../devices/link/bundle.js";
import { createMemoryDeviceOpStore } from "../devices/memory.js";
import { createGenesis } from "../devices/statement.js";
import { UnixMillisSchema } from "../social/core/primitives.js";
import { cast, castAddressSigner, castSigner, createSeqIds } from "../testing/peer/cast.js";
import { createManualClock } from "../testing/peer/clock.js";
import { createLoopbackNetwork } from "../testing/peer/loopback.js";
import type { Stream, Transport } from "../transport/ports.js";
import { createPeerCoreStore } from "./core/ids.js";
import { createLinkHost, createPeer } from "./peer.js";

function recordTransport(transport: Transport, frames: unknown[]): Transport {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const record = (stream: Stream): Stream => ({
    ...stream,
    async send(frame) {
      await stream.send(frame);
      frames.push(JSON.parse(decoder.decode(frame)));
    },
  });
  return {
    ...transport,
    onStream: (handler) => transport.onStream((from, stream) => handler(from, record(stream))),
    async dial(to) {
      const dialed = await transport.dial(to);
      return dialed.ok ? { ...dialed, stream: record(dialed.stream) } : dialed;
    },
  };
}

it("reproduces the shared successful link transcript using the TypeScript runtimes", async () => {
  const now = UnixMillisSchema.parse(1_700_000_000_000);
  const clock = createManualClock(now);
  const network = createLoopbackNetwork({ clock });
  const existingSigner = castSigner("nancy");
  const newSigner = castAddressSigner("nancy.phone");
  const identity = existingSigner.key;
  const existing_frames: unknown[] = [];
  const new_frames: unknown[] = [];
  const existingOps = createMemoryDeviceOpStore();
  const newOps = createMemoryDeviceOpStore();
  await existingOps.put(identity, [await createGenesis(existingSigner)]);
  const existing = createPeer({
    identity: { key: identity, card: cast.nancy.card },
    store: createPeerCoreStore(identity),
    transport: recordTransport(network.transportFor(identity), existing_frames),
    clock,
    signer: existingSigner,
    ids: createSeqIds("nancy"),
    devices: { identity, ops: existingOps },
  });
  const host = createLinkHost({
    transport: recordTransport(network.transportFor(newSigner.key), new_frames),
    clock,
    signer: newSigner,
    ops: newOps,
    async importBundle(bundle, receivedIdentity) {
      const imported = await importLinkBundle(createPeerCoreStore(receivedIdentity), bundle, receivedIdentity);
      expect(imported.profile).toMatchObject({ name: cast.nancy.card.displayName });
      expect(imported.skipped).toBe(0);
    },
  });
  try {
    const { offer, text, link: joining } = host.openOffer({ random: (length) => new Uint8Array(length).fill(9) });
    const started = await existing.devices.linkNewDevice(text);
    if (!started.ok) throw new Error(`could not start link: ${started.reason}`);
    const link = started.value;
    await network.settle();
    await link.idle();
    expect(joining.words()).toHaveLength(4);
    expect(link.words()).toEqual(joining.words());
    joining.confirm(true);
    link.confirm(true);
    expect(await host.waitForResult()).toMatchObject({ identity });
    await network.settle();
    await link.idle();
    expect(link.state().phase).toBe("done");
    const installed = await newOps.list(identity);
    expect(installed).toHaveLength(2);
    expect(await existingOps.list(identity)).toEqual(installed);

    const fixture = new URL("../../../rust/fixtures/devices/link/transcript.json", import.meta.url);
    expect({ now, offer, existing_frames, new_frames }).toStrictEqual(JSON.parse(readFileSync(fixture, "utf8")));
  } finally {
    host.stop();
    await existing.close();
  }
});
