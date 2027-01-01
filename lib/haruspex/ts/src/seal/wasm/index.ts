// the seal manager of the rust crate, compiled to wasm (`npm run build:seal-wasm`)
// and loaded lazily on first use: fetched by url in browsers (vite resolves the url without a
// plugin), read from disk in node and vitest. the types below are hand-written from the rust serde
// types in rust/src/seal/manager/types.rs (schema-codegen does not see that module: it compiles
// alone in seal-wasm without zod_gen), so keep them in step with it.

type Base64url = string;
type IdentityKey = string;
type DeviceKey = string;
type OutId = number;

export interface DeviceRef { identity: IdentityKey; device: DeviceKey }

export interface TicketPolicy {
  suites: string[];
  per_suite: number;
  last_resort: number;
  refill_below: number;
  lifetime_ms: number;
  last_resort_lifetime_ms: number;
}

/** R2 and the re-key to the current suite. */
export interface RotationOptions {
  update_every_ms: number;
  follow_current: boolean;
}

/** R3 and R4: the settle window and the retry of a commit that did not get through. */
export interface IntentPolicy {
  max_retries: number;
  backoff_ms: number[];
}

export interface SealOptions {
  current_suite: string;
  require_suite: string | null;
  rotation: RotationOptions;
  retention_epochs: number;
  tickets: TicketPolicy;
  intents: IntentPolicy;
  /** R1: the wait per rank before taking over a change the committer left undone. */
  takeover_ms: number;
  /** R5: how long a thread may stay behind before asking to be added again. */
  behind_timeout_ms: number;
  max_sealed_leaves: number;
  max_state_bytes: number;
}

/** what `createSealManager` takes; missing options take the rust defaults. */
export interface SealInit {
  state?: Base64url | null;
  me: { seed: Base64url; identity: IdentityKey };
  options?: Partial<Omit<SealOptions, "tickets" | "rotation" | "intents">> & {
    tickets?: Partial<TicketPolicy>;
    rotation?: Partial<RotationOptions>;
    intents?: Partial<IntentPolicy>;
  };
  /** a test seed for the manager's own randomness. */
  rng_seed?: Base64url;
}

/** the devices each identity may use (role "device" keys only). */
export type AllowedDevices = Record<IdentityKey, DeviceKey[]>;
export type Audience = { type: "person"; id: IdentityKey } | { type: "group"; id: string };
export type Via = { type: "direct" } | { type: "relay"; peer: string };
export type AckResult =
  | { type: "stored" } | { type: "duplicate" } | { type: "delivered" } | { type: "failed" }
  | { type: "refused"; reason: string };
export type Gate = { type: "none" } | { type: "after_ack"; commit: OutId };

export interface HeldItem {
  id: string;
  kind: string;
  suite: string;
  target: string;
  slot: string | null;
  payload: Base64url;
  received_at: number;
  via: Via;
}

export interface OutItem {
  out: OutId;
  kind: string;
  suite: string;
  target: DeviceKey;
  slot: string | null;
  ttl_ms: number;
  payload: Base64url;
  gate: Gate;
}

export interface Delivery { item: string; thread: string; content_type: string; body: Base64url; sender: DeviceRef }

export interface TicketBundle {
  v: number;
  device: DeviceKey;
  identity: IdentityKey;
  created_at: number;
  tickets: { suite: string; kind: "normal" | "last_resort"; bytes: Base64url }[];
  key_statements?: unknown[];
  /** threads this device asks to be added to again (R5). */
  resync?: string[];
}

export type Ask = { type: "tickets"; device: DeviceKey } | { type: "publish"; bundle: TicketBundle };

export type Notice =
  | { type: "thread_ready"; thread: string; peer: IdentityKey; suite: string }
  | { type: "thread_state"; thread: string; state: string }
  | { type: "device_pending"; thread: string; device: DeviceKey }
  | { type: "waiting_for_device"; identity: IdentityKey }
  | { type: "suite_downgraded"; thread: string; suite: string; current: string }
  | { type: "removed"; thread: string }
  | { type: "rotated"; thread: string; epoch: number }
  | { type: "tickets_expired"; device: DeviceKey; count: number };

export type SealErrorCode =
  | "unknown_suite" | "suite_mismatch" | "malformed_envelope" | "unknown_thread" | "thread_exists"
  | "not_allowed" | "bad_credential" | "removed" | "past_epoch" | "behind" | "already_opened"
  | "tampered" | "no_ticket" | "crypto" | "state_too_large" | "commit_failed";

/** what a method returns. persist `state` first, then hand over the rest. */
export interface Effects {
  state: Base64url | null;
  put: OutItem[];
  deliver: Delivery[];
  taken: string[];
  ask: Ask[];
  emit: Notice[];
  errors: { code: SealErrorCode; message: string }[];
}

export interface PendingDevice { thread: string; device: DeviceRef }

export interface SealView {
  me: DeviceRef;
  threads: {
    thread: string;
    peer: IdentityKey;
    suite: string;
    epoch: number | null;
    members: DeviceRef[];
    superseded_by: string | null;
    archived: boolean;
    primary: boolean;
    behind: boolean;
  }[];
  pending_devices: PendingDevice[];
  tickets: Record<DeviceKey, number>;
  orphans: number;
  dropped_orphans: number;
  gated: number;
  /** this device's commits not merged yet (R4). */
  intents: number;
}

/** each method's json input and output. a bad input comes back as `Effects` with a typed error. */
export interface SealMethods {
  on_devices: { input: { identity: IdentityKey; active: DeviceKey[]; now: number }; output: Effects };
  on_tickets: { input: { bundle: TicketBundle; allowed: AllowedDevices; now: number }; output: Effects };
  send: {
    input: { to: Audience; content_type: string; body: Base64url; opts?: { ttl_ms?: number | null }; now: number };
    output: Effects;
  };
  on_items: { input: { items: HeldItem[]; allowed: AllowedDevices; now: number }; output: Effects };
  on_ack: { input: { out: OutId; result: AckResult; now: number }; output: Effects };
  tick: { input: { now: number }; output: Effects };
  /**
   * this device's tickets for `device` alone: its own normal tickets (unused ones issued again)
   * and the shared last resort; the bundle is the effects' publish ask.
   */
  issue: { input: { device: DeviceKey; now: number }; output: Effects };
  /** this device's shared bundle (last resort tickets and resync threads; no state change). */
  bundle: { input: { now: number }; output: TicketBundle };
  snapshot: { input: Record<string, never>; output: SealView };
  pending_devices: { input: { thread: string }; output: PendingDevice[] };
}

/** one device's manager. calls are synchronous and must not interleave; `free` releases the wasm memory. */
export interface SealManager {
  call<M extends keyof SealMethods>(method: M, input: SealMethods[M]["input"]): SealMethods[M]["output"];
  free(): void;
}

/** the wasm-bindgen glue of `npm run build:seal-wasm` (rust/src/seal wasm binding). */
export interface SealWasm {
  default(input: { module_or_path: URL }): Promise<unknown>;
  initSync(input: { module: BufferSource }): unknown;
  SealManager: new (init: string) => { call(method: string, input: string): string; free(): void };
  SealDevice: new (seed: Uint8Array, identity: string) => {
    device(): string;
    ticket(suite: string, now: number): Uint8Array;
    create_thread(suite: string, thread: Uint8Array, now: number): void;
    add_devices(thread: Uint8Array, tickets: Uint8Array, allowed: string, now: number): {
      commit: Uint8Array | null;
      welcome: Uint8Array;
    };
    seal(thread: Uint8Array, contentType: string, bytes: Uint8Array): Uint8Array;
    open(envelope: Uint8Array, allowed: string, now: number): {
      kind: string;
      content_type: string;
      bytes: Uint8Array;
      sender: string;
    };
    remove_device(thread: Uint8Array, device: string): Uint8Array;
    rotate(thread: Uint8Array, now: number): Uint8Array;
  };
}

let loading: Promise<SealWasm> | undefined;

/** loads and instantiates the wasm once; a failed load is retried on the next call. */
export function loadSealWasm(): Promise<SealWasm> {
  loading ??= (async () => {
    const glue: SealWasm = await import("./pkg/seal.js");
    const url = new URL("./pkg/seal_bg.wasm", import.meta.url);
    const fs = globalThis.process?.getBuiltinModule?.("node:fs");
    if (fs) glue.initSync({ module: fs.readFileSync(url) });
    else await glue.default({ module_or_path: url });
    return glue;
  })().catch((error: unknown) => {
    loading = undefined;
    throw new Error("the seal wasm did not load (run `npm run build:seal-wasm`)", { cause: error });
  });
  return loading;
}

/** a manager for one device; throws `"<code>: <message>"` when `init` is malformed. */
export async function createSealManager(init: SealInit): Promise<SealManager> {
  const manager = new (await loadSealWasm()).SealManager(JSON.stringify(init));
  return {
    call: (method, input) => JSON.parse(manager.call(method, JSON.stringify(input))),
    free: () => manager.free(),
  };
}
