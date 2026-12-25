// a sealed chat world: every peer gets the real seal manager (its wasm build) over a memory seal
// store, and a loopback carrier that moves only `ChatCarrierEnvelope` ciphertext between online
// peers. the ticket exchange CHAT-1 puts on the wire is done here directly. the chat view then adds
// the chat events each peer saw and `wire`: how many items crossed and whether any text a scenario
// sent was readable in them (it never may be). the twin of rust's testing/peer/world/chat.rs.

import { blake3 } from "@noble/hashes/blake3.js";

import type { PeerKey } from "../../../identity/index.js";
import {
  CHAT_CONTENT_TYPE, type ChatCarrierEnvelope, type ChatEvent, type CiphertextCarrier, type PeerChat, type PeerChatOptions,
} from "../../../peer/chat.js";
import { createManagedSeal, type ManagedSeal } from "../../../peer/core/chat/seal.js";
import { createMemorySealStore } from "../../../seal/memory.js";
import { cast } from "../cast.js";
import type { PeerSetup } from "../declared.js";
import type { Transport } from "../../../transport/ports.js";
import { buildAddressWorld } from "../world.js";
import type { CastName } from "../types.js";

const encoder = new TextEncoder();

/** what the sealed chat of one world shares, and what the chat scenario adapter asks of it. */
export interface SealedChatWorld {
  /** the world's clock. */
  now(): number;
  /** a scenario sent this text; the view checks no wire item carries it readable. */
  sent(text: string): void;
  /** seals content the harness wrote with the sender's own seal and carries it like any item. */
  sendSealed(from: PeerKey, to: PeerKey, content: unknown, now: number): Promise<{ ok: true } | { ok: false; error: string }>;
  view(key: PeerKey): { events: ChatEvent[]; wire: { items: number; plaintext: boolean } };
}

function contains(haystack: Uint8Array, needle: Uint8Array): boolean {
  if (needle.length === 0) return false;
  outer: for (let at = 0; at + needle.length <= haystack.length; at++) {
    for (let index = 0; index < needle.length; index++) if (haystack[at + index] !== needle[index]) continue outer;
    return true;
  }
  return false;
}

const derive = (purpose: string, name: string) => blake3(encoder.encode(`haruspex-cast-${purpose}:${name}`));

/** a world of `names` whose peers chat through the real seal manager over the loopback network. */
export async function buildSealedChatWorld(
  names: readonly CastName[],
  wrap?: (transport: Transport, name: CastName) => Transport,
  setups?: Readonly<Partial<Record<CastName, PeerSetup>>>,
) {
  const seals = new Map<PeerKey, ManagedSeal>();
  const receivers = new Map<PeerKey, PeerChat>();
  const events = new Map<PeerKey, ChatEvent[]>();
  const wire: Uint8Array[] = [];
  const texts: string[] = [];
  let online: (key: PeerKey) => boolean = () => false;
  let clock: () => number = () => 0;

  const carrierFor = (local: PeerKey): CiphertextCarrier => ({
    async deliver(envelope: ChatCarrierEnvelope) {
      const receiver = receivers.get(envelope.to);
      if (!online(local) || !online(envelope.to) || !receiver) return { ok: false, reason: "unreachable" };
      wire.push(envelope.sealed.slice());
      const received = await receiver.receive(envelope.sealed);
      return received.ok ? { ok: true, receipt: "delivered" } : { ok: false, reason: `${received.reason}: ${received.detail}` };
    },
  });

  const options = new Map<CastName, PeerChatOptions>();
  for (const name of names) {
    const key = cast[name].key;
    const seal = await createManagedSeal({
      store: createMemorySealStore(),
      me: { seed: derive("device", name), identity: key },
      options: { current_suite: "mls-1", tickets: { suites: ["mls-1"], per_suite: 2, last_resort: 1, refill_below: 1 } },
      rngSeed: derive("rng", name),
    });
    seals.set(key, seal);
    options.set(name, { seal, carrier: carrierFor(key) });
  }

  const chatWorld: SealedChatWorld = {
    now: () => clock(),
    sent: (text) => void texts.push(text),
    async sendSealed(from, to, content, now) {
      const seal = seals.get(from);
      if (!seal) return { ok: false, error: "sendSealed needs a sealed peer" };
      const carrier = carrierFor(from);
      const queue = [...await seal.seal(to, CHAT_CONTENT_TYPE, encoder.encode(JSON.stringify(content)), now)];
      while (queue.length > 0) {
        const item = queue.shift()!;
        const receipt = await carrier.deliver(item);
        queue.push(...await seal.acked(item.out, receipt.ok ? receipt.receipt : { reason: receipt.reason }, now));
        if (!receipt.ok) return { ok: false, error: receipt.reason };
      }
      return { ok: true };
    },
    view(key) {
      const readable = texts.map((text) => encoder.encode(text));
      return {
        events: events.get(key) ?? [],
        wire: { items: wire.length, plaintext: wire.some((item) => readable.some((text) => contains(item, text))) },
      };
    },
  };

  const world = buildAddressWorld<CastName>(names, wrap, setups, (name) => ({ chat: options.get(name)! }), chatWorld);
  online = (key) => world.network.isOnline(key);
  clock = () => world.clock.now();
  for (const name of names) {
    const peer = world.peers[name];
    receivers.set(peer.key, peer.chat);
    peer.chat.subscribe((event) => {
      const seen = events.get(peer.key) ?? [];
      seen.push(event);
      events.set(peer.key, seen);
    });
  }

  // every device publishes a bundle; every other one learns it with the device list.
  const now = world.clock.now();
  const sealed = [...seals];
  const bundles = [];
  for (const [, seal] of sealed) {
    const [bundle] = await seal.offer(now);
    if (!bundle) throw new Error("a device published no tickets");
    bundles.push(bundle);
  }
  for (const [, seal] of sealed) {
    for (const [index, [other, theirs]] of sealed.entries()) {
      // the manager names a device by its device key text, which is a peer key.
      await seal.learn(other, [theirs.device as PeerKey], theirs === seal ? [] : [bundles[index]], now);
    }
  }

  return {
    ...world,
    /** closes the peers, then frees each manager's wasm memory. */
    async close() {
      await Promise.all(Object.values(world.peers).map((peer) => peer.close()));
      for (const seal of seals.values()) seal.free();
    },
  };
}
