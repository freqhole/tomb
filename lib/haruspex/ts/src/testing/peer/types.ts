// the contract for peer test utilities and the shared scenario format.

import type { PeerKey } from "../../identity/index.js";
import type { DeviceSnapshot, deviceViews } from "../../panel/view-models/devices.js";
import type { SharedAppsView } from "../../panel/view-models/friend-requests.js";
import type { PeerSettings, PeerSnapshot } from "../../peer/api.js";
import type { PeerOptions } from "../../peer/assemble.js";
import type { AppRegistration } from "../../peer/apps.js";
import type { Clock } from "../../peer/ports.js";
import type { UnixMillis } from "../../social/core/primitives.js";
import type { ProfileStatus } from "../../social/profile/profile.js";
import type { TransportStatus } from "../../transport/ports.js";
import type { groupScenarioView } from "./groups/adapter.js";
import type { createChatScenario } from "./chat/adapter.js";
import type { createBackupScenario } from "./backup/adapter.js";
import type { createAppDataScenario } from "./app-data.js";

export interface ManualClock extends Clock {
  /** moves time forward by `ms` and runs every callback that became due, in time order. */
  advance(ms: number): void;
  advanceTo(at: UnixMillis): void;
  /** number of callbacks still waiting. */
  pendingCount(): number;
}

/** an in-process network of transports for tests, scenarios and storybook. */
export interface LoopbackNetwork {
  transportFor(self: PeerKey): PeerOptions["transport"];
  /** an offline peer cannot be dialed (dial fails with `unreachable`) and open streams to it close. */
  setOnline(peer: PeerKey, online: boolean): void;
  /** sets the simulated transport state and notifies peer snapshots. */
  setConnectionStatus(peer: PeerKey, status: TransportStatus): void;
  isOnline(peer: PeerKey): boolean;
  /** every frame sent from the first call on (the same array each call), for wire checks in tests. */
  tap(): Uint8Array[];
  /**
   * resolves when no delivery or handler is in flight and nothing more can happen without a
   * timer firing. timers do not fire during settle; the clock decides when they do.
   */
  settle(): Promise<void>;
  /** inbound handler tasks still running, for settle-limit failures. */
  pendingHandlers(): number;
}

export type CastName =
  | "nancy" | "sluggo" | "fritzi" | "rollo" | "butch" | "irma" | "oona" | "phil" | "agnes";

export type CastAddress = CastName | `${CastName}.${string}`;

/**
 * a fixed character. the key is a real ed25519-v1 public key from a public seed (see
 * `castSigner`), so the same name gives the same key in every test, scenario and story.
 */
export interface CastMember {
  readonly name: CastName;
  readonly key: PeerKey;
  readonly card: { readonly displayName: string; readonly bio: string };
}

// ---- scenario format (shared by rust and ts; files live in lib/haruspex/rust/fixtures/scenarios) ----

export type ScenarioStep<Name extends CastAddress = CastName> =
  /** run a command as one peer, including settings changes and network probes. */
  | { readonly peer: Name; readonly do: string; readonly args?: Readonly<Record<string, unknown>> }
  /** partial-match assertion on that peer's ScenarioView: every field named here must match, extra fields are ignored. */
  | { readonly peer: Name; readonly expect: Readonly<Record<string, unknown>> }
  | { readonly settle: true }
  /** advance the manual clock; durations like "30s", "5m", "1h", "60d". */
  | { readonly advance: string }
  | { readonly offline: Name }
  | { readonly online: Name }
  | { readonly restart: Name };

export interface Scenario<Name extends CastAddress = CastName> {
  readonly name: string;
  readonly cast: readonly Name[];
  readonly steps: readonly ScenarioStep<Name>[];
  /** names a known bug the scenario reproduces: the runner expects it to fail. */
  readonly knownBug?: string;
  /** variations a runner also tries after the plain scenario (see `VARIATIONS`). */
  readonly variations?: readonly string[];
}

/** what an assertion sees: peers are cast names where known, otherwise the key text. */
export interface ScenarioView {
  readonly apps?: readonly AppRegistration[];
  readonly groups?: ReturnType<typeof groupScenarioView>;
  readonly chat?: Awaited<ReturnType<ReturnType<typeof createChatScenario>["view"]>>;
  readonly backup?: Awaited<ReturnType<ReturnType<typeof createBackupScenario>["view"]>>;
  /** direct app data this peer's subscriptions received, with cast names, and the app data drop counts. */
  readonly appData?: ReturnType<ReturnType<typeof createAppDataScenario>["view"]>;
  readonly friends: readonly {
    readonly peer: string;
    readonly status: "pending" | "accepted" | "allowed" | "blocked";
    /** the friend's display name (its stored card, else the directory); only on accepted friends. */
    readonly name?: string;
    readonly alias?: string | null;
    readonly tags?: readonly string[];
    readonly presence?: "online" | "offline" | "nearby" | "unknown";
    /** when a heartbeat from the friend was last recorded, in milliseconds, or null. */
    readonly lastSeen?: number | null;
    /** names of the groups this peer and the friend are both in, sorted. */
    readonly sharedGroups?: readonly string[];
  }[];
  readonly requests: {
    readonly incoming: readonly {
      readonly from: string; readonly status: string; readonly expiresAt: number | null;
      readonly relayed?: boolean; readonly sharedApps?: SharedAppsView | null;
      /** the names shown for "also knows", sorted, or null when none of the peer's friends said yes. */
      readonly mutualFriends?: readonly string[] | null;
    }[];
    readonly outgoing: readonly {
      readonly to: string; readonly status: string; readonly expiresAt: number | null;
      /** how far a pending request got: queued, sent, held or waiting. */
      readonly delivery?: string;
    }[];
    readonly open?: ScenarioView["requests"]["incoming"];
    readonly handled?: ScenarioView["requests"]["incoming"];
  };
  /** whether a change notice reached subscribers since the last `markNotified`. */
  readonly notified?: boolean;
  /** who may see this peer online. */
  readonly audience: string;
  readonly reachability?: string;
  /** the privacy answers in effect, with the app's locks. */
  readonly settings?: PeerSettings;
  /** the limits in effect and how much of each is used. */
  readonly limits?: PeerSnapshot["limits"];
  readonly probe?: { readonly replies: number; readonly closed: number; readonly pullAdvertised: boolean };
  /** the last profile reply this peer's probe got: the shown fields, or "silent". */
  readonly profileReply?: unknown;
  readonly relayReply?: unknown;
  readonly relayPuts?: readonly { readonly app: string | null; readonly target: string }[];
  /** the codes of what the peer dropped or could not do, in the order seen. */
  readonly findings: readonly string[];
  readonly requestsSuppressed?: number;
  /** each peer whose release this peer shows a notice for, with the notice. */
  readonly versionNotices?: readonly { readonly peer: string; readonly kind: string; readonly min?: string }[];
  /** how many times this peer dialed each peer since the world was built (ts runner). */
  readonly dials?: Readonly<Record<string, number>>;
  readonly devices?: DeviceSnapshot;
  readonly connection?: PeerSnapshot["connection"];
  readonly profile?: Pick<PeerSnapshot["self"], "bio"> & { readonly status?: ProfileStatus | null };
  readonly wipes?: number;
  readonly deviceViews?: ReturnType<typeof deviceViews>;
  /** device sets replayed from this peer's device op store (ts runner), by identity label. */
  readonly deviceSets?: Readonly<Record<string, {
    active: readonly string[]; suspended: readonly string[]; removed: readonly string[]; storedOps?: number; retired?: boolean;
  }>>;
  readonly deviceSetsRulesTooNew?: readonly string[];
  /** the identity labels whose device ops this peer has persisted (ts runner). */
  readonly storedAuthority?: readonly string[];
  readonly presenceTransitions?: readonly { peer: string; online: boolean }[];
  readonly relayHeldFor?: readonly string[];
  /** this device's link ceremony (ts runner): its phase, the failure reason and the words to compare. */
  readonly link?: { readonly phase: string; readonly reason?: string; readonly words: readonly string[] };
  readonly sync?: {
    readonly profile?: Readonly<Record<string, unknown>>;
    readonly notices?: readonly unknown[];
    readonly skew?: readonly unknown[];
    readonly traceSkew?: readonly unknown[];
    readonly activeDevices: readonly string[];
    readonly storedOps: number;
    readonly wallBounded?: boolean;
    readonly edges: number;
    readonly tombstones: number;
    readonly messages: number;
    readonly summaryPages: number;
    readonly recordBatches: number;
    /** each device's activity entry this peer holds, with the device's cast name. */
    readonly activity?: readonly unknown[];
  };
}

/** the adapter the runner drives over the peer facade. */
export interface ScenarioPeer<Name extends CastAddress = CastName> {
  readonly name: Name;
  run(command: string, args: Readonly<Record<string, unknown>>): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;
  view(): Promise<ScenarioView>;
  /** closes and reopens the peer on the same store, as an app does at launch. */
  restart(): Promise<void>;
  /** resolves when the peer's background work (timers, incoming streams) has settled. */
  idle?(): Promise<void>;
}

/** what the runner needs from its environment. */
export interface ScenarioEnv<Name extends CastAddress = CastName> {
  readonly peers: Readonly<Record<Name, ScenarioPeer<Name>>>;
  readonly clock: ManualClock;
  readonly network: LoopbackNetwork;
}

/** the outcome of one step; a failed `expect` carries both sides as json text so a failure reads clearly. */
export interface ScenarioStepResult<Name extends CastAddress = CastName> {
  readonly index: number;
  readonly step: ScenarioStep<Name>;
  readonly ok: boolean;
  /** present when ok is false: a command error, or "expected ... but got ..." for an expect. */
  readonly message?: string;
  readonly expected?: string;
  readonly actual?: string;
}

export interface ScenarioReport<Name extends CastAddress = CastName> {
  readonly name: string;
  readonly ok: boolean;
  readonly steps: readonly ScenarioStepResult<Name>[];
  readonly knownBug?: string;
}
