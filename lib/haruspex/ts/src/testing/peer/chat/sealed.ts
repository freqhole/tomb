// a sealed chat world using the real wasm manager and the peer's own wire.

import { blake3 } from "@noble/hashes/blake3.js";
import { sha256 } from "@noble/hashes/sha256.js";

import type { PeerKey } from "../../../identity/index.js";
import { fromBase64url } from "../../../identity/foundation/base64url.js";
import type { ChatEvent, PeerChatOptions } from "../../../peer/chat.js";
import { createManagedSeal, type ManagedSeal } from "../../../peer/core/chat/seal.js";
import { createMemorySealStore } from "../../../seal/memory.js";
import { addressIdentity, cast, castAddressSigner } from "../cast.js";
import type { DeclaredScenario } from "../declared.js";
import { buildDeviceWorld } from "../device-world.js";
import type { CastAddress } from "../types.js";

const encoder = new TextEncoder();

/** what the sealed chat of one world shares, and what the chat scenario adapter asks of it. */
export interface SealedChatWorld {
  /** the world's clock. */
  now(): number;
  /** a scenario sent this text; the view checks no wire item carries it readable. */
  sent(text: string): void;
  /** seals content the harness wrote with the sender's own seal and carries it like any item. */
  sendSealed(from: PeerKey, to: PeerKey, content: unknown, now: number): Promise<{ ok: true } | { ok: false; error: string }>;
  view(key: PeerKey): { events: ChatEvent[]; wire: { items: number; plaintext: boolean; ticketsTraded: boolean } };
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
export async function buildSealedChatWorld(scenario: DeclaredScenario<CastAddress>) {
  const names = scenario.cast;
  const seals = new Map<PeerKey, ManagedSeal>();
  const events = new Map<PeerKey, ChatEvent[]>();
  const texts: string[] = [];
  let wire: Uint8Array[] = [];
  let clock: () => number = () => 0;
  let send: SealedChatWorld["sendSealed"] = async () => ({ ok: false, error: "world not ready" });
  const options = new Map<CastAddress, PeerChatOptions>();
  for (const name of names) {
    const key = castAddressSigner(name).key;
    const seal = await createManagedSeal({
      store: createMemorySealStore(),
      me: { seed: sha256(`haruspex-cast:${name.replace(".", ":")}`), identity: cast[addressIdentity(name)].key },
      options: { current_suite: "mls-1", tickets: { suites: ["mls-1"], per_suite: 2, last_resort: 1, refill_below: 1 } },
      rngSeed: derive("rng", name),
    });
    seals.set(key, seal);
    options.set(name, { seal });
  }

  const chatWorld: SealedChatWorld = {
    now: () => clock(),
    sent: (text) => void texts.push(text),
    sendSealed: (...args) => send(...args),
    view(key) {
      const readable = texts.map((text) => encoder.encode(text));
      let items = 0;
      let ticketsTraded = false;
      let plaintext = false;
      for (const frame of wire) {
        try {
          const message = JSON.parse(new TextDecoder().decode(frame)) as Record<string, unknown>;
          if (message.type === "haruspex:seal-tickets") ticketsTraded = true;
          const entries = message.type === "haruspex:relay-items" && Array.isArray(message.items) ? message.items
            : message.type === "haruspex:relay-put" ? [message] : [];
          for (const item of entries as Record<string, unknown>[]) {
            if (item.kind !== "haruspex:mls") continue;
            items++;
            const payload = typeof item.payload === "string" ? fromBase64url(item.payload) : undefined;
            if (payload && readable.some((text) => contains(payload, text))) plaintext = true;
            delete item.payload;
          }
          if (readable.some((text) => contains(encoder.encode(JSON.stringify(message)), text))) plaintext = true;
        } catch {
          if (readable.some((text) => contains(frame, text))) plaintext = true;
        }
      }
      return {
        events: events.get(key) ?? [],
        wire: { items, plaintext, ticketsTraded },
      };
    },
  };

  const world = await buildDeviceWorld(scenario, (name) => options.get(name)!, chatWorld);
  wire = world.network.tap();
  clock = () => world.clock.now();
  send = async (from, to, content) => {
    const name = names.find((address) => castAddressSigner(address).key === from);
    if (!name) return { ok: false, error: "sendSealed needs a sealed peer" };
    const result = await world.cores[name].sendSealedContent(to, encoder.encode(JSON.stringify(content)));
    return result.ok ? result : { ok: false, error: result.reason };
  };
  for (const name of names) {
    const peer = world.peers[name];
    const device = castAddressSigner(name).key;
    peer.chat.subscribe((event) => {
      const seen = events.get(device) ?? [];
      seen.push(event);
      events.set(device, seen);
    });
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
