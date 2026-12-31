// the `SealPort` over the real seal manager (its wasm build): one device's manager, its state kept
// in a `SealStore` before anything it produced leaves. an item on the wire is a small binary frame
// around the manager's own envelope bytes, which only another manager can open. the frame is the
// rust `ManagedSeal`'s, byte for byte.

import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import { base64url, fromBase64url } from "../../../identity/foundation/base64url.js";
import { parsePeerKey, type PeerKey } from "../../../identity/index.js";
import type { SealStore } from "../../../seal/store.js";
import {
  createSealManager, type AllowedDevices, type Effects, type HeldItem, type OutItem, type SealInit, type SealManager,
  type TicketBundle,
} from "../../../seal/wasm/index.js";
import type { CarrierReceipt, ChatCarrierEnvelope, OpenedChat, OpenedItem, SealedState, SealedThread, SealOutput, SealPort } from "../../chat.js";
import { ciphertextFromSealed, type Ciphertext } from "../../chat.js";

const FRAME_V1 = 1;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const SUPPORTED_SUITES = new Set(["mls-1", "mls-pq-1", "mls-pq-2"]);

export interface ManagedSealOptions {
  readonly store: SealStore;
  /** the device's 32-byte seed and the identity it belongs to. */
  readonly me: { readonly seed: Uint8Array; readonly identity: PeerKey };
  readonly options?: SealInit["options"];
  /** a test seed for the manager's own randomness. */
  readonly rngSeed?: Uint8Array;
}

/** a `SealPort` backed by the seal manager, with the ticket exchange and clock the peer drives. */
export interface ManagedSeal extends Required<SealPort> {
  /** the device key the manager names this device by. */
  readonly device: string;
  /** releases the manager's wasm memory. */
  free(): void;
}

function putText(out: number[], text: string): boolean {
  const bytes = encoder.encode(text);
  if (bytes.length > 0xffff) return false;
  out.push(bytes.length >> 8, bytes.length & 0xff, ...bytes);
  return true;
}

/** `[1][kind][suite][target][slot or empty]` then the payload; each text a u16 length and its bytes. */
function frame(kind: string, suite: string, target: string, slot: string | null, payload: Uint8Array): Uint8Array | undefined {
  const out = [FRAME_V1];
  if (!putText(out, kind) || !putText(out, suite) || !putText(out, target)) return;
  if (slot === null) out.push(0);
  else {
    out.push(1);
    if (!putText(out, slot)) return;
  }
  const framed = new Uint8Array(out.length + payload.length);
  framed.set(out);
  framed.set(payload, out.length);
  return framed;
}

function encode(item: OutItem): Uint8Array | undefined {
  const payload = fromBase64url(item.payload);
  return payload && frame(item.kind, item.suite, item.target, item.slot, payload);
}

/** an item that came over the wire, for this device (`target`), as the seal port takes it. */
export function wireItem(kind: string, suite: string, target: string, slot: string | null, payload: Uint8Array): Ciphertext | undefined {
  const framed = frame(kind, suite, target, slot, payload);
  return framed && ciphertextFromSealed(framed);
}

/** the item a frame carries; its id is the held item id of the same kind and payload. */
export function unframe(sealed: Uint8Array, now: number): HeldItem | undefined {
  let at = 1;
  const take = () => {
    if (at + 2 > sealed.length) return;
    const length = (sealed[at] << 8) | sealed[at + 1];
    if (at + 2 + length > sealed.length) return;
    const bytes = sealed.subarray(at + 2, at + 2 + length);
    at += 2 + length;
    try { return decoder.decode(bytes); }
    catch { return; }
  };
  if (sealed[0] !== FRAME_V1) return;
  const kind = take();
  const suite = take();
  const target = take();
  if (kind === undefined || suite === undefined || target === undefined || at >= sealed.length) return;
  const hasSlot = sealed[at++];
  let slot: string | null = null;
  if (hasSlot === 1) {
    const text = take();
    if (text === undefined) return;
    slot = text;
  } else if (hasSlot !== 0) return;
  const payload = sealed.subarray(at);
  const kindBytes = encoder.encode(kind);
  const id = bytesToHex(blake3(Uint8Array.from([...kindBytes, 0, ...payload])));
  return { id, kind, suite, target, slot, payload: base64url(payload), received_at: now, via: { type: "direct" } };
}

/** the device's seal, its state loaded from `store` when there is one. */
export async function createManagedSeal({ store, me, options, rngSeed }: ManagedSealOptions): Promise<ManagedSeal> {
  const init = (state: Uint8Array | undefined): SealInit => ({
    state: state ? base64url(state) : null,
    me: { seed: base64url(me.seed), identity: me.identity },
    ...(options && { options }),
    ...(rngSeed && { rng_seed: base64url(rngSeed) }),
  });
  let manager: SealManager = await createSealManager(init(undefined));
  const device = manager.call("snapshot", {}).me.device;
  const stored = await store.load(device);
  if (stored) {
    manager.free();
    manager = await createSealManager(init(stored));
  }
  // this device is always allowed; the rest of its identity's devices come with `learn`.
  const allowed: AllowedDevices = { [me.identity]: [device] };
  // the resync threads (R5) last offered to each device, in memory only: a restart offers them once more.
  const offered = new Map<string, string>();
  let tail: Promise<unknown> = Promise.resolve();

  /** one call at a time: the manager is synchronous, the store is not. */
  function locked<T>(work: () => Promise<T>): Promise<T> {
    const run = tail.then(work, work);
    tail = run.catch(() => undefined);
    return run;
  }

  /** keeps the new state before the effects are used; a failed write puts the stored state back. */
  async function persist(effects: Effects, now: number): Promise<Effects> {
    if (effects.state === null) return effects;
    const state = fromBase64url(effects.state);
    try {
      if (!state) throw new Error("the manager's state is not base64url");
      await store.save(device, state, now);
    } catch (error) {
      const previous = await store.load(device).catch(() => undefined);
      if (previous) {
        const restored = await createSealManager(init(previous)).catch(() => undefined);
        if (restored) {
          manager.free();
          manager = restored;
        }
      }
      throw new Error(`state_write_failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    return effects;
  }

  function envelopes(puts: readonly OutItem[]): ChatCarrierEnvelope[] {
    return puts.flatMap((put) => {
      if (put.gate.type !== "none") return [];
      const identity = Object.entries(allowed).find(([, devices]) => devices.includes(put.target))?.[0];
      const to = identity === undefined ? undefined : parsePeerKey(identity);
      const sealed = encode(put);
      return to?.ok && sealed ? [{ to: to.peer_key, device: put.target, out: put.out, sealed: ciphertextFromSealed(sealed) }] : [];
    });
  }

  /** the chats a call delivered, each in the pair its thread is with. */
  function chatsOf(effects: Effects): OpenedChat[] {
    const book = effects.deliver.length > 0 ? manager.call("snapshot", {}).threads : [];
    return effects.deliver.flatMap((delivery) => {
      const audience = book.find((each) => each.thread === delivery.thread)?.peer;
      const sender = parsePeerKey(delivery.sender.identity);
      const peer = parsePeerKey(audience ?? "");
      const body = fromBase64url(delivery.body);
      return sender.ok && peer.ok && body
        ? [{ sender: sender.peer_key, peer: peer.peer_key, contentType: delivery.content_type, body }] : [];
    });
  }

  /** runs one manager call, keeps its state, and answers its puts and chats (none on a failed write). */
  async function step(now: number, call: () => Effects): Promise<SealOutput & { effects?: Effects }> {
    try {
      const effects = await persist(call(), now);
      return { carry: envelopes(effects.put), chats: chatsOf(effects), effects };
    } catch {
      return { carry: [], chats: [] };
    }
  }

  function threads(): SealedThread[] {
    const view = manager.call("snapshot", {});
    // assumption (CHAT): without a configured current suite, no thread counts as downgraded.
    const current = options?.current_suite;
    const identities = new Set([
      ...Object.keys(allowed),
      ...view.threads.filter((thread) => thread.archived).map((thread) => thread.peer),
    ]);
    return [...identities].sort().flatMap((identity) => {
      if (identity === view.me.identity) return [];
      const peer = parsePeerKey(identity);
      if (!peer.ok) return [];
      const thread = view.threads.find((each) => each.peer === identity && each.primary && !each.archived);
      const archived = view.threads.find((each) => each.peer === identity && each.archived);
      const devices = allowed[identity] ?? [];
      const ticketed = devices.some((each) => (view.tickets[each] ?? 0) > 0);
      const suite = thread?.suite ?? archived?.suite ?? current ?? "";
      const state: SealedState = thread
        ? !SUPPORTED_SUITES.has(thread.suite) ? "unsupported_suite" : thread.behind ? "catching_up" : "ready"
        : archived ? "removed" : ticketed ? "ready" : "waiting_for_device";
      return [{
        peer: peer.peer_key, state, suite, classicalOnly: current !== undefined && suite !== current,
        devices: thread ? thread.members.filter((member) => member.identity === identity).map((member) => member.device) : [],
      }];
    });
  }

  return {
    device,
    status: () => "ready",
    start: () => Promise.resolve(),
    offer: (to, now) => locked(async () => {
      await step(now, () => manager.call("tick", { now }));
      const { effects } = await step(now, () => manager.call("issue", { device: to, now }));
      // the bundle for `to` leaves only once the state that issued it is stored; otherwise the
      // shared bundle (the last resort) goes alone
      const issued = effects?.ask.find((ask) => ask.type === "publish");
      const bundle = issued?.type === "publish" ? issued.bundle : manager.call("bundle", { now });
      offered.set(to, [...bundle.resync ?? []].sort().join("\n"));
      return [bundle];
    }),
    learn: (identity, devices, bundles, now) => locked(async () => {
      const active = new Set<string>(devices);
      if (identity === me.identity) active.add(device);
      allowed[identity] = [...active];
      const steps = [await step(now, () => manager.call("on_devices", { identity, active: [...active], now }))];
      for (const bundle of bundles) {
        steps.push(await step(now, () => manager.call("on_tickets", { bundle: bundle as TicketBundle, allowed, now })));
      }
      return { chats: steps.flatMap((each) => each.chats), carry: steps.flatMap((each) => each.carry) };
    }),
    lacking: (devices) => locked(async () => {
      const { tickets } = manager.call("snapshot", {});
      // a thread this device asks to be added to again goes to every device once, through the
      // usual exchange (R5); a device that holds no tickets is traded with as before
      const resync = [...manager.call("bundle", { now: 0 }).resync ?? []].sort().join("\n");
      return devices.filter((each) => (tickets[each] ?? 0) === 0 || (resync !== "" && offered.get(each) !== resync));
    }),
    tick: (now) => locked(() => step(now, () => manager.call("tick", { now }))),
    threads: () => locked(async () => threads()),
    seal: (to, contentType, body, now) => locked(async () => {
      const effects = await persist(manager.call("send", {
        to: { type: "person", id: to }, content_type: contentType, body: base64url(body), now,
      }), now);
      if (effects.put.length === 0 && effects.errors.length > 0) {
        throw new Error(effects.errors.map(({ code }) => code).join(", "));
      }
      return envelopes(effects.put);
    }),
    acked: (out, receipt: CarrierReceipt | { readonly reason: string }, now) => locked(async () => {
      const result = receipt === "delivered" ? { type: "delivered" as const }
        : receipt === "held" ? { type: "stored" as const } : { type: "failed" as const };
      try {
        return envelopes((await persist(manager.call("on_ack", { out, result, now }), now)).put);
      } catch {
        return [];
      }
    }),
    open: (sealed: Ciphertext, now) => locked(async (): Promise<OpenedItem> => {
      // assumption (CHAT): every item counts as direct; a commit that came the long way is not
      // held for the settle window until the frame says how it came.
      const item = unframe(sealed, now);
      if (!item) return { chats: [], carry: [], taken: false };
      const receive = () => step(now, () => manager.call("on_items", { items: [item], allowed, now }));
      const { chats, carry, effects } = await receive();
      if (!effects || effects.taken.includes(item.id)) return { chats, carry, taken: effects !== undefined };
      // an item kept to open later is taken too, now that its keeping is stored. the manager answers
      // an item it saw before as taken unless it still keeps it (one it refused stays the relay's).
      const again = await receive();
      return {
        chats: [...chats, ...again.chats], carry: [...carry, ...again.carry],
        taken: again.effects !== undefined && !again.effects.taken.includes(item.id),
      };
    }),
    free: () => manager.free(),
  };
}
