import { describe, expect, it, vi } from "vitest";
import { encodeLink, linkHello } from "../../../devices/link/wire.js";
import { createMemoryDeviceOpStore } from "../../../devices/memory.js";
import { createGenesis } from "../../../devices/statement.js";
import type { PeerKey } from "../../../identity/index.js";
import { verifySignature } from "../../../identity/verify-signature.js";
import type { Reachability } from "../../../social/profile/reachability.js";
import { cast, castSigner, createSeqIds } from "../../../testing/peer/cast.js";
import { createManualClock } from "../../../testing/peer/clock.js";
import { createLoopbackNetwork } from "../../../testing/peer/loopback.js";
import type { Transport } from "../../../transport/ports.js";
import { createPeerCore } from "../core.js";
import { peerCoreSnapshot } from "../ids.js";
import { createMemorySocialStore } from "../../../social/store/memory.js";
import { PeerLinkError } from "./link.js";

const identity = cast.nancy.key;

async function world(options: { reachability?: Reachability } = {}) {
  const clock = createManualClock();
  const network = createLoopbackNetwork({ clock });
  const genesis = await createGenesis(castSigner("nancy"));
  const listeners = { nancy: 0, sluggo: 0 };
  const verify = vi.fn(verifySignature);
  const core = async (name: "nancy" | "sluggo") => {
    const ops = createMemoryDeviceOpStore();
    await ops.put(identity, [genesis]);
    const base = network.transportFor(cast[name].key);
    const transport: Transport = { ...base, onStream: (handler) => { listeners[name]++; return base.onStream(handler); } };
    const created = createPeerCore({
      identity: { key: identity, card: { displayName: "nancy", bio: "baseline" } },
      store: createMemorySocialStore(peerCoreSnapshot(identity)), transport, clock, signer: castSigner(name),
      ids: createSeqIds(name), presence: { audience: "nobody" }, reachability: name === "sluggo" ? options.reachability : "open",
      devices: { identity, ops, verify }, sync: {},
    });
    await created.idle();
    return created;
  };
  const [laptop, phone] = [await core("nancy"), await core("sluggo")];

  /** sends a device-link hello from `from` to the phone and reports what came back. */
  async function knock(from: PeerKey = cast.fritzi.key) {
    const dialed = await network.transportFor(from).dial(cast.sluggo.key);
    if (!dialed.ok) throw new Error("knock could not dial");
    await dialed.stream.send(encodeLink(linkHello(from, "hello")));
    let replies = 0;
    for await (const _ of dialed.stream.frames()) replies++;
    return replies;
  }
  async function linkDropped() {
    const finding = (await phone.read()).findings.find(({ code }) => code === "reachability_dropped");
    return finding === undefined ? 0 : (JSON.parse(finding.detail!) as { counts: Record<string, number> }).counts.link_request ?? 0;
  }
  async function link() {
    const opened = await phone.openLinkOffer();
    const existing = await laptop.linkNewDevice(opened.text);
    await network.settle();
    await Promise.all([opened.link.idle(), existing.idle()]);
    return { opened, existing };
  }
  async function confirm({ opened, existing }: Awaited<ReturnType<typeof link>>) {
    existing.confirm(true);
    opened.link.confirm(true);
    for (let round = 0; round < 4; round++) {
      await network.settle();
      await Promise.all([opened.link.idle(), existing.idle(), laptop.idle(), phone.idle()]);
    }
  }
  return { clock, network, laptop, phone, listeners, verify, knock, linkDropped, link, confirm };
}

describe("device link admission in the peer core", () => {
  it("closes a device-link hello unanswered and counts it when no offer is open", async () => {
    const env = await world({ reachability: "friends" });
    expect(await env.knock()).toBe(0);
    await env.network.settle();
    expect(await env.linkDropped()).toBe(1);
  });

  it("drops a second device-link hello while a link is active", async () => {
    const env = await world({ reachability: "friends" });
    const { opened } = await env.link();
    expect(opened.link.state().phase).toBe("comparing_code");
    expect(await env.knock()).toBe(0);
    expect(await env.linkDropped()).toBe(1);
    expect(opened.link.state().phase).toBe("comparing_code");
  });

  it("drops a device-link hello once the offer has expired or the link is done", async () => {
    const expired = await world({ reachability: "friends" });
    await expired.phone.openLinkOffer({ ttlMs: 1_000 });
    expired.clock.advance(1_000);
    expect(await expired.knock()).toBe(0);
    expect(await expired.linkDropped()).toBe(1);

    const done = await world({ reachability: "friends" });
    const linked = await done.link();
    await done.confirm(linked);
    expect(linked.opened.link.state().phase).toBe("done");
    expect(await done.knock()).toBe(0);
    expect(await done.linkDropped()).toBe(1);
  });

  it("drops a device-link hello under nobody even with an open offer", async () => {
    const env = await world({ reachability: "nobody" });
    await env.phone.openLinkOffer();
    expect(await env.knock()).toBe(0);
    const finding = (await env.phone.read()).findings.find(({ code }) => code === "reachability_dropped");
    expect(JSON.parse(finding!.detail!).counts.hello).toBe(1);
  });

  it("keeps the core the only stream listener through a whole link", async () => {
    const env = await world();
    await env.confirm(await env.link());
    expect(env.listeners).toEqual({ nancy: 1, sluggo: 1 });
  });

  it("refuses a second offer or link with a typed busy error while one is open", async () => {
    const env = await world();
    const opened = await env.phone.openLinkOffer();
    await expect(env.phone.openLinkOffer()).rejects.toMatchObject({ reason: "busy" });
    await expect(env.phone.linkNewDevice(opened.text)).rejects.toBeInstanceOf(PeerLinkError);
    await env.laptop.linkNewDevice(opened.text);
    await expect(env.laptop.linkNewDevice(opened.text)).rejects.toMatchObject({ reason: "busy" });
  });

  it("links through the core's verifier, imports the bundle and syncs the new sibling", async () => {
    const env = await world();
    await env.laptop.setSyncProfile({ bio: "from the laptop" });
    const linked = await env.link();
    expect(linked.opened.link.words()).toEqual(linked.existing.words());
    expect(linked.opened.link.words()).toHaveLength(4);
    await env.confirm(linked);
    expect([linked.opened.link.state().phase, linked.existing.state().phase]).toEqual(["done", "done"]);
    expect(linked.opened.link.imported()).toBeDefined();
    expect(env.verify).toHaveBeenCalled();
    expect((await env.phone.read()).sync?.profile.bio).toBe("from the laptop");
  });
});
