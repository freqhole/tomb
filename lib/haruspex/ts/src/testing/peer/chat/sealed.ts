// a sealed chat world using the real wasm manager and the peer's own wire.

import { blake3 } from "@noble/hashes/blake3.js";
import { sha256 } from "@noble/hashes/sha256.js";

import { HARUSPEX_VERSION } from "../../../index.js";
import type { PeerKey } from "../../../identity/index.js";
import { fromBase64url } from "../../../identity/foundation/base64url.js";
import type { ChatEvent, PeerChatOptions } from "../../../peer/chat.js";
import { parse } from "../../../peer/core/chat/content.js";
import { reading } from "../../../peer/core/chat/send.js";
import { createManagedSeal, type ManagedSeal } from "../../../peer/core/chat/seal.js";
import { DEFAULT_RECORD_LIMITS } from "../../../record/extra.js";
import { createMemorySealStore } from "../../../seal/memory.js";
import { addressIdentity, cast, castAddressSigner } from "../cast.js";
import type { DeclaredScenario } from "../declared.js";
import { buildDeviceWorld } from "../device-world.js";
import type { CastAddress } from "../types.js";
import type { SealedChatWorld } from "./adapter.js";
import { waitingTargetSchema } from "./schema.js";

const encoder = new TextEncoder();

function contains(haystack: Uint8Array, needle: Uint8Array): boolean {
  if (needle.length === 0) return false;
  outer: for (let at = 0; at + needle.length <= haystack.length; at++) {
    for (let index = 0; index < needle.length; index++) if (haystack[at + index] !== needle[index]) continue outer;
    return true;
  }
  return false;
}

/** every string value in a decoded frame; field names like `nonce` are not message text. */
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value === null || typeof value !== "object") return [];
  return Object.values(value).flatMap(strings);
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
  const upgraded = new Set<CastAddress>();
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
    async upgrade(device) {
      const name = nameOf(device);
      if (!name) throw new Error("not a sealed peer");
      upgraded.add(name);
      await core(device).restart();
      await core(device).idle();
    },
    async backlog(device) {
      const name = nameOf(device);
      if (!name) throw new Error("not a sealed peer");
      return reading(world.stores[name], async (tx) => {
        const unknown = (await tx.listOpaque("chat_unknown", DEFAULT_RECORD_LIMITS)).filter((row) => row.deletedAt === null).length;
        const targets: Record<string, number> = {};
        for (const row of await tx.listOpaque("chat_waiting", DEFAULT_RECORD_LIMITS)) {
          if (row.deletedAt !== null) continue;
          const { target } = waitingTargetSchema.parse(row.value);
          targets[target] = (targets[target] ?? 0) + 1;
        }
        return { unknown, targets };
      });
    },
    view(key) {
      const readable = texts.map((text) => encoder.encode(text));
      let items = 0;
      let ticketsTraded = false;
      let plaintext = false;
      const sealedIds = new Set<string>();
      const taken = new Set<string>();
      for (const frame of wire) {
        try {
          const message = JSON.parse(new TextDecoder().decode(frame)) as Record<string, unknown>;
          if (message.type === "haruspex:seal-tickets") ticketsTraded = true;
          if (message.type === "haruspex:relay-taken" && Array.isArray(message.ids)) {
            for (const id of message.ids) if (typeof id === "string") taken.add(id);
          }
          const entries = message.type === "haruspex:relay-items" && Array.isArray(message.items) ? message.items
            : message.type === "haruspex:relay-put" ? [message] : [];
          for (const item of entries as Record<string, unknown>[]) {
            if (item.kind !== "haruspex:mls") continue;
            items++;
            if (typeof item.id === "string") sealedIds.add(item.id);
            const payload = typeof item.payload === "string" ? fromBase64url(item.payload) : undefined;
            if (payload && readable.some((text) => contains(payload, text))) plaintext = true;
            delete item.payload;
          }
          if (readable.some((text) => strings(message).some((value) => contains(encoder.encode(value), text)))) plaintext = true;
        } catch {
          if (readable.some((text) => contains(frame, text))) plaintext = true;
        }
      }
      return {
        events: events.get(key) ?? [],
        wire: { items, taken: [...taken].filter((id) => sealedIds.has(id)).length, plaintext, ticketsTraded },
      };
    },
  };

  const world = await buildDeviceWorld(scenario, (name) => options.get(name)!, chatWorld, (name) => ({
    get version() { return upgraded.has(name) ? "scenario-upgrade" : HARUSPEX_VERSION; },
    parse(body, max) {
      if (upgraded.has(name)) {
        try {
          const value: unknown = JSON.parse(new TextDecoder().decode(body));
          if (typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "future-text") {
            return parse(encoder.encode(JSON.stringify({ ...value, kind: "text" })), max);
          }
        } catch {
          // the ordinary reader handles invalid content.
        }
      }
      return parse(body, max);
    },
  }));
  wire = world.network.tap();
  clock = () => world.clock.now();
  const nameOf = (device: PeerKey) => names.find((address) => castAddressSigner(address).key === device);
  function core(device: PeerKey) {
    const name = nameOf(device);
    if (!name) throw new Error("not a sealed peer");
    return world.cores[name];
  }
  send = async (from, to, content) => {
    const name = nameOf(from);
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
