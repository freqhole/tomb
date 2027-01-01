// the relay kinds registry: one row per kind a relay holds, with the default caps as data. a kind
// with no row is refused kind_not_allowed. an operator or app overrides a row's caps through its
// relay policy; the numbers here are defaults, never protocol constants. the twin of rust's
// relay/kinds.rs, pinned to it by fixtures/relay/v2/kinds.json.

export interface RelayKindCaps {
  readonly maxPayloadBytes: number;
  /** absent: the deadline signed inside the payload (the friend kinds). */
  readonly defaultTtlMs?: number;
  readonly maxTtlMs: number;
  readonly maxItemsPerTarget: number;
  readonly maxBytesPerTarget?: number;
  readonly maxItemsPerPeer?: number;
  /** the bytes all items of this kind may take together, so one kind cannot evict another. */
  readonly poolBytes?: number;
}

export interface RelayKindRow {
  readonly kind: string;
  /** the suites a put may name; any other is refused suite_not_allowed. */
  readonly suites: readonly string[];
  /** slot: one item per (target, slot), replaced by the next put. */
  readonly delivery: "queue" | "slot" | "queue_or_slot";
  /** the target form the kind accepts; any other is refused target_not_allowed. */
  readonly target: "identity" | "device" | "locator";
  /**
   * write_key_on_hub: a hub-class relay takes any peer with a valid write-key proof, a friend relay its friends.
   * applicant: any authenticated applicant carrying the target authority's signed delegation to this
   * relay hub for the named app; it needs no app role and gains none.
   */
  readonly handOver: "friends" | "write_key_on_hub" | "applicant";
  readonly caps: RelayKindCaps;
}

const KIB = 1024;
const MIB = 1024 * KIB;
const DAY_MS = 24 * 60 * 60 * 1000;

const friendRow = (kind: string): RelayKindRow => ({
  kind,
  suites: ["none"],
  delivery: "queue",
  target: "identity",
  handOver: "friends",
  caps: { maxPayloadBytes: 16 * KIB, maxTtlMs: 60 * DAY_MS, maxItemsPerTarget: 20, maxItemsPerPeer: 50 },
});

export const RELAY_KINDS: readonly RelayKindRow[] = [
  friendRow("haruspex:friend-request"),
  friendRow("haruspex:friend-outcome"),
  {
    kind: "haruspex:mls",
    suites: ["mls-1", "mls-pq-1"],
    delivery: "queue",
    target: "device",
    handOver: "friends",
    caps: {
      maxPayloadBytes: 64 * KIB,
      defaultTtlMs: 30 * DAY_MS,
      maxTtlMs: 60 * DAY_MS,
      maxItemsPerTarget: 500,
      maxBytesPerTarget: 8 * MIB,
      maxItemsPerPeer: 1000,
      poolBytes: 64 * MIB,
    },
  },
  {
    kind: "haruspex:app",
    suites: ["hpke-1", "hpke-pq-1"],
    delivery: "queue_or_slot",
    target: "device",
    handOver: "friends",
    caps: {
      maxPayloadBytes: 64 * KIB,
      defaultTtlMs: 14 * DAY_MS,
      maxTtlMs: 60 * DAY_MS,
      maxItemsPerTarget: 100,
      maxBytesPerTarget: 4 * MIB,
    },
  },
  {
    kind: "haruspex:backup",
    suites: ["key-1"],
    delivery: "slot",
    target: "locator",
    handOver: "write_key_on_hub",
    caps: {
      maxPayloadBytes: 10 * MIB,
      defaultTtlMs: 90 * DAY_MS,
      maxTtlMs: 365 * DAY_MS,
      maxItemsPerTarget: 1,
      poolBytes: 256 * MIB,
    },
  },
  {
    kind: "haruspex:admission",
    suites: ["x25519-hkdf-sha256-aes128gcm"],
    delivery: "queue",
    target: "identity",
    handOver: "applicant",
    // no per-peer cap: the relay hub counts 4 per applicant identity per app instead.
    caps: { maxPayloadBytes: 16 * KIB, maxTtlMs: 30 * DAY_MS, maxItemsPerTarget: 200 },
  },
];

export const relayKind = (kind: string): RelayKindRow | undefined => RELAY_KINDS.find((row) => row.kind === kind);
