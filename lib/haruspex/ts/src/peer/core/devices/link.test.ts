import { describe, expect, it, vi } from "vitest";
import { decodeLink, encodeLink, linkHello, type LinkWire } from "../../../devices/link/wire.js";
import { createMemoryDeviceOpStore } from "../../../devices/memory.js";
import { createGenesis } from "../../../devices/statement.js";
import { base64url } from "../../../identity/foundation/base64url.js";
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
  async function knock(from: PeerKey = cast.fritzi.key, claimed = from) {
    const dialed = await network.transportFor(from).dial(cast.sluggo.key);
    if (!dialed.ok) throw new Error("knock could not dial");
    await dialed.stream.send(encodeLink(linkHello(claimed, "hello")));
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
    const notifications = vi.fn();
    const unsubscribe = env.phone.notifications.subscribe(notifications, ({ kind }) => kind === "device-link");
    const { opened } = await env.link();
    expect(opened.link.state().phase).toBe("comparing_code");
    expect(await env.knock()).toBe(0);
    expect(await env.linkDropped()).toBe(1);
    expect(opened.link.state().phase).toBe("comparing_code");
    await env.phone.idle();
    expect(notifications).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "device-link" }));
    expect((await env.phone.read()).inbox.byKind["device-link"]).toMatchObject({ unread: 1 });
    unsubscribe();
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

  it("binds the hello to the transport key before consuming the offer", async () => {
    const env = await world({ reachability: "nobody" });
    await expect(env.phone.openLinkOffer({ dial: Array<string>(8).fill("x".repeat(256)) })).rejects.toThrow();
    expect(await env.knock()).toBe(0);
    const opened = await env.phone.openLinkOffer();
    expect(opened.offer.expiresAt - env.clock.now()).toBe(300_000);
    expect(await env.knock(cast.fritzi.key, cast.nancy.key)).toBe(0);
    expect(opened.link.state().phase).toBe("showing_offer");
    expect(await env.linkDropped()).toBe(2);
  });

  it("counts link attempts by transport key before allowing a key to take an offer", async () => {
    const env = await world({ reachability: "nobody" });
    for (let i = 0; i < 3; i++) expect(await env.knock(cast.nancy.key)).toBe(0);
    const linked = await env.link();
    expect(linked.existing.state().phase).toBe("failed");
    expect(linked.opened.link.state().phase).toBe("showing_offer");
    env.clock.advance(60_000);
    const retry = await env.laptop.linkNewDevice(linked.opened.text);
    await env.network.settle();
    await retry.idle();
    expect(retry.state().phase).toBe("comparing_code");
  });

  it.each(["bad nonce", "disconnect", "cancel"])("does not reveal the offer on an unproven hello: %s", async (action) => {
    const env = await world({ reachability: "nobody" });
    const events = vi.fn();
    env.phone.trace(events);
    const { link } = await env.phone.openLinkOffer({ random: (length) => new Uint8Array(length).fill(1) });
    const dialed = await env.network.transportFor(cast.fritzi.key).dial(cast.sluggo.key);
    if (!dialed.ok) throw new Error("knock could not dial");
    const { stream } = dialed;
    const frames = stream.frames()[Symbol.asyncIterator]();
    await stream.send(encodeLink(linkHello(cast.fritzi.key, "hello")));
    const first = await frames.next();
    expect(first.done ? undefined : decodeLink(first.value)).toEqual(linkHello(cast.sluggo.key, "hello-ok"));
    if (action === "bad nonce") {
      const request: LinkWire = {
        type: "haruspex:link-request", v: 1, nonce: base64url(new Uint8Array(16)),
        existingKey: cast.fritzi.key, identity,
      };
      await stream.send(encodeLink(request));
    } else if (action === "cancel") {
      link.cancel();
    } else {
      stream.close();
    }
    expect((await frames.next()).done).toBe(true);
    await env.network.settle();
    await link.idle();
    expect(link.words()).toBeUndefined();
    expect(link.state().phase).toBe("failed");
    expect(await env.knock()).toBe(0);
    expect(events.mock.calls.map(([event]) => event)).toEqual([
      { kind: "device-link", peer: cast.fritzi.key, at: env.clock.now() },
    ]);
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
    const appearance = { label: "private-link-name", icon: "desktop" } as const;
    expect(await env.laptop.run({ kind: "editDeviceAppearance", key: identity, appearance })).toEqual({ ok: true });
    const linked = await env.link();
    expect(linked.opened.link.words()).toEqual(linked.existing.words());
    expect(linked.opened.link.words()).toHaveLength(4);
    await env.confirm(linked);
    expect([linked.opened.link.state().phase, linked.existing.state().phase]).toEqual(["done", "done"]);
    expect(linked.opened.link.imported()).toBeDefined();
    expect(JSON.stringify(linked.opened.link.imported())).not.toMatch(/private-link-name|desktop/);
    expect(env.verify).toHaveBeenCalled();
    expect((await env.phone.read()).sync?.profile.bio).toBe("from the laptop");
    expect((await env.phone.read()).devices.appearance?.[identity]).toEqual(appearance);
  });
});
