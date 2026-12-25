// the shared state of one open peer core: ports, the service, the known-peer index and the
// background-work tracker. the other files in this directory are functions over this context.

import type { LinkWire } from "../../devices/link/wire.js";
import type { AvatarStore } from "../../avatar/ports.js";
import type { DeviceOptions } from "../../devices/ops.js";
import { parsePeerKey, type PeerKey } from "../../identity/index.js";
import { memoizeVerify } from "../../identity/memoize-verify.js";
import type { Signer } from "../../identity/signing.js";
import { verifySignature } from "../../identity/verify-signature.js";
import type { FeatureMap } from "../../protocol/features.js";
import { DEFAULT_RECORD_LIMITS } from "../../record/extra.js";
import type { RelayMessage } from "../../relay/messages.js";
import { DEFAULT_RELAY_POLICY, type RelayPolicy, type RelayStore } from "../../relay/ports.js";
import type {
  Effect,
  EffectReport,
  SocialError,
  SocialScope,
  SocialSnapshot,
  SocialStore,
} from "../../social/core/contracts.js";
import type { Introduction } from "../../social/core/decision.js";
import { SocialService } from "../../social/service/service.js";
import type { EffectExecutor } from "../../social/service/support.js";
import { DEFAULT_PRESENCE_AUDIENCE, type PresenceAudience } from "../../social/profile/presence.js";
import type { Reachability } from "../../social/profile/reachability.js";
import type { ProfilePolicy, ProfileStatus } from "../../social/profile/profile.js";
import type { WireBody } from "../../social/request/wire.js";
import type { SenderProfile } from "../../social/request/wire.js";
import { verifyFriendOrigin, type SocialOriginBinding, type VerifiedSocialOrigin } from "../../social/request/origin.js";
import { FriendEdgeService } from "../../social/friend/service.js";
import { RecordIdSchema } from "../../social/core/primitives.js";
import type { Stream, Transport } from "../../transport/ports.js";
import type { Clock, IdSource } from "../ports.js";
import type { GroupPort } from "../groups.js";
import { PEER_CORE_CALLER, scopeFor } from "./ids.js";
import { serializeStore } from "./lock.js";
import type { FriendProof } from "./proof.js";
import { createDeviceDirectory } from "./devices/directory.js";
import { createDeviceExchange } from "./devices/exchange.js";
import type { createTrace } from "./trace.js";
import { createInboundBudget, type InboundBudgetOptions } from "./reachability/budget.js";
import { createSyncHandler, type DeviceSyncOptions, type SyncFinding } from "../../sync/handler.js";
import { createSyncStore } from "../../sync/store.js";
import { profileFields, settingsFields } from "../../sync/records.js";
import type { SyncRecord } from "../../sync/merge.js";
import type { AvatarExchange } from "./avatar/port.js";
import { createVersionGate, type VersionOptions } from "./version/gate.js";
import { resolveLimits, type SocialLimits } from "../../social/core/limits.js";
import {
  lockedValue, projectPolicy, type RequestsAnswer, type SettingLocks, type SettingValues,
} from "./settings/rules.js";

/** a non-capability finding the peer saw at runtime: something dropped, unsent or unsupported. */
export interface EmergentItem {
  readonly code: string;
  readonly detail: string;
  readonly sync?: SyncFinding;
}

export interface CoreContextOptions extends VersionOptions {
  readonly identity: {
    readonly key: PeerKey;
    readonly card: { readonly displayName: string; readonly bio: string };
  };
  readonly store: SocialStore;
  readonly transport: Transport;
  /** signs for this device; with devices configured, its key matches the transport key. */
  readonly signer: Signer;
  readonly clock: Clock;
  readonly ids: IdSource;
  readonly onEmergent?: (item: EmergentItem) => void;
  readonly onChange?: () => void;
  /** heartbeat interval, stale timeout and the starting audience. */
  readonly presence?: PresenceOptions;
  readonly reachability?: Reachability;
  readonly inboundBudget?: InboundBudgetOptions;
  readonly devices?: DeviceOptions;
  readonly sync?: DeviceSyncOptions;
  /** picture storage for this peer instance; defaults to memory. */
  readonly avatarStore?: AvatarStore;
  /**
   * who sees each of this app's profile `ext` namespaces, by audience (for example
   * `{ disclosure: [{ audience: "friend", fields: ["ext:game"] }] }`). it only narrows: a namespace
   * reaches an audience the person's own policy shows `apps` to, and one not named here is never
   * sent to anyone.
   */
  readonly profileDisclosure?: ProfilePolicy;
  /**
   * `locks`: settings the app fixes, each with the reason the person sees; the person's own answers
   * stay stored underneath. `requests`: the starting answer to whether strangers may send friend
   * requests, used until an answer is stored.
   */
  readonly settings?: { readonly locks?: SettingLocks; readonly requests?: RequestsAnswer };
  /**
   * the app's limits over the defaults; each value is kept within its policy floor and ceiling
   * (see `social/core/limits.ts`). the effective limits are in `snapshot.limits`.
   */
  readonly limits?: Partial<SocialLimits>;
  /**
   * holding items for friends and handing ours to relays when a peer is offline; without it this
   * peer neither offers nor uses relay-items. `outbox` keeps undelivered outcomes (memory when absent).
   */
  readonly relay?: {
    readonly store: RelayStore;
    readonly policy?: RelayPolicy;
    readonly relays?: readonly PeerKey[];
    readonly outbox?: RelayStore;
  };
}

/** how a send ended: on the target's stream, held by a relay, or neither. */
export type Delivery = "direct" | "relayed" | "failed";

export interface RelayExchange {
  send(message: RelayMessage): Promise<void>;
  reply(): Promise<RelayMessage | undefined>;
}

export interface Relay {
  /** the features this peer offers in hello and hello-ok. */
  readonly features: FeatureMap;
  /** a peer proved reachable: push our outbox to it, and what we hold for it when it is a friend or a relay. */
  arrived(peer: PeerKey, device: PeerKey): Promise<void>;
  servePull(peer: PeerKey, session: RelayExchange): Promise<void>;
  refresh(): Promise<void>;
  /** hands a signed statement its target did not take to up to three relays; true when one holds it. */
  handOff(binding: SocialOriginBinding, proof: FriendProof): Promise<boolean>;
  /** a relay holds this request, so the backstop timer does not resend it. */
  held(requestId: string): boolean;
  /** announces this peer and starts watching for long gaps. */
  start(): void;
  close(): void;
}

export interface Timers {
  /** brings retry and expiry timers in line with the stored records. */
  reconcile(): Promise<void>;
  /** resends live outbound requests to a peer that just proved reachable. */
  flush(peer: PeerKey): Promise<void>;
  /** arms the clear of the own status at its `clearAt`, or clears it now when that has passed. */
  status(): void;
  close(): void;
}

/** the open link offer's door: the core hands it a link hello and drops the stream when it declines. */
export interface LinkIntake {
  intake(device: PeerKey, stream: Stream, hello: LinkWire, frames: AsyncIterator<Uint8Array>): Promise<void> | undefined;
  close(): void;
}

export interface PresenceOptions {
  /** how often a heartbeat goes to the people allowed to see us (default 30 s). */
  readonly intervalMs?: number;
  /** how long after its last heartbeat a friend still counts as online (default 90 s). */
  readonly staleAfterMs?: number;
  /** who may see us online until the person chooses; a stored choice wins over this (default friends). */
  readonly audience?: PresenceAudience;
}

export interface Presence {
  start(): void;
  ensureTicking(): void;
  /** the friends whose heartbeat is recent enough. */
  online(): ReadonlySet<PeerKey>;
  /** a heartbeat arrived from an authenticated device of the resolved identity. */
  received(from: PeerKey, device: PeerKey): Promise<void>;
  prune(peer: PeerKey): Promise<void>;
  /** sends one heartbeat to a peer now, if its edge and our audience allow it. */
  beatTo(peer: PeerKey): Promise<void>;
  close(): void;
}

const PEER_KIND = "peer_core_peer";

export class CoreContext {
  readonly key: PeerKey;
  readonly store: SocialStore;
  readonly service: SocialService;
  readonly silentService: SocialService;
  readonly inboundBudget: ReturnType<typeof createInboundBudget>;
  readonly friends: FriendEdgeService;
  readonly intro: Introduction;
  readonly profile: SenderProfile;
  /** the own status as synced; it never goes into the introduction a stranger sees. */
  status: ProfileStatus | null = null;
  readonly syncStore: ReturnType<typeof createSyncStore>;
  readonly sync?: ReturnType<typeof createSyncHandler>;
  avatars!: AvatarExchange;
  groups!: GroupPort;
  readonly devices?: ReturnType<typeof createDeviceDirectory>;
  readonly deviceExchange?: ReturnType<typeof createDeviceExchange>;
  readonly versions: ReturnType<typeof createVersionGate>;
  send!: (to: PeerKey, body: WireBody, explicit?: boolean) => Promise<Delivery>;
  timers!: Timers;
  presence!: Presence;
  relay!: Relay;
  links?: LinkIntake;
  /** the settings as the person chose them; `audience`, `reachability` and `requests` are them with the app's locks. */
  readonly chosen: Partial<SettingValues>;
  audience: PresenceAudience;
  reachability: Reachability = "nobody";
  requests?: RequestsAnswer;
  relayPolicy: RelayPolicy;
  readonly limits: SocialLimits;
  private readonly known = new Set<PeerKey>();
  private readonly background = new Set<Promise<unknown>>();
  private readonly originProofs = new WeakMap<object, VerifiedSocialOrigin>();

  constructor(readonly options: CoreContextOptions, readonly trace: ReturnType<typeof createTrace>) {
    if (options.devices) {
      this.options = { ...options, devices: { ...options.devices, verify: memoizeVerify(options.devices.verify ?? verifySignature) } };
    }
    this.key = options.identity.key;
    const { devices, sync, signer, transport, clock } = this.options;
    if (devices && (devices.identity !== this.key || signer.key !== transport.self)) {
      throw new Error("device identity or transport signer does not match peer options");
    }
    if (sync && !devices) throw new Error("device sync requires device options");
    if (devices) {
      this.devices = createDeviceDirectory(this, devices);
      this.deviceExchange = createDeviceExchange(this, devices);
    }
    this.versions = createVersionGate(options, () => this.relay.features, options.onChange);
    this.audience = options.presence?.audience ?? DEFAULT_PRESENCE_AUDIENCE;
    this.chosen = { presence: this.audience };
    this.relayPolicy = options.relay?.policy ?? DEFAULT_RELAY_POLICY;
    this.limits = resolveLimits(options.limits);
    this.store = serializeStore(options.store, options.onChange, sync ? () => {
      const { scope, prepare } = this.syncStore;
      return { scope, prepare, pushed: (records) => { this.track(this.sync!.push(records)); } };
    } : undefined);
    const { displayName, bio } = options.identity.card;
    this.profile = { name: displayName, bio };
    this.intro = {
      name: displayName, bio, avatar: null, accent: null, message: null, via: null, vouchedBy: null,
    };
    this.syncStore = createSyncStore(this.store, clock, this.key, transport.self);
    if (sync && devices) {
      this.sync = createSyncHandler(devices, sync, transport, clock, this.syncStore, {
        finding: (sync) => {
          const detail = sync.code === "sync_clock_skew"
            ? `device clock is ${sync.ahead} ms ahead for ${sync.kind} ${sync.id}`
            : `a sibling sent another device's ${sync.kind} ${sync.id}`;
          options.onEmergent?.({ code: sync.code, detail, sync });
          if (this.trace.active) this.trace.emit({ kind: "dropped", code: sync.code, peer: sync.peer, item: sync.id, sync });
        },
        refused: (peer) => this.emergent("sync_not_sibling", "device sync counterparty is not active", peer),
        ignored: (peer, count) => this.emergent("sync_records_ignored", `${count} sync records were ignored`, peer),
        rejected: (peer, count) => this.emergent("device_ops_rejected", `${count} device operations were rejected`, peer),
        overQuota: (peer, count) => this.emergent("device_ops_over_quota", `${count} device operations were over quota`, peer),
        truncated: (peer, count) =>
          this.emergent("tags_merge_truncated", `${count} friend tags were dropped past the per-friend limit`, peer),
        applied: async (records) => {
          await this.applySyncView(records);
          if (records.some(({ kind }) => kind === "own_profile" || kind === "friend_edge")) {
            this.track(this.avatars.cleanup());
          }
        },
        connected: (peer, avatar) => { this.track(this.avatars.synced(peer, avatar)); },
      }, async () => (await this.devices!.active(this.key)).filter((key) => key !== transport.self));
    }
    this.service = this.createService();
    this.silentService = this.createService(undefined, true);
    this.inboundBudget = createInboundBudget(options.clock, options.inboundBudget);
    this.friends = new FriendEdgeService({ store: this.store, caller: PEER_CORE_CALLER });
  }

  createService(onSendError?: (error: unknown) => void, silent = false): SocialService {
    const executor: EffectExecutor = {
      execute: (effects) => silent
        ? Promise.resolve(effects.map(({ id }) => ({
            type: "executed", receipt: { effectId: id, status: "failed" },
          })))
        : this.execute(effects, onSendError),
    };
    return new SocialService({
      store: this.store,
      caller: PEER_CORE_CALLER,
      effects: executor,
      localProfile: this.profile,
      originVerifier: {
        verify: (proof) => typeof proof === "object" && proof !== null
          ? this.originProofs.get(proof) ?? null : null,
      },
    });
  }

  async verifyOrigin(proof: unknown, binding: SocialOriginBinding, authority?: unknown, device?: PeerKey) {
    const { from } = binding.event;
    const verify = async () => {
      const stored = await this.devices?.held(from);
      const verified = await verifyFriendOrigin(proof, binding, { ...this.options.devices, device, authority, stored });
      if (!verified) return null;
      if (this.devices && verified.proved.length) {
        const kept = await this.devices.keep(from, verified.proved);
        if (kept === "refused") return null;
        if (kept === "cache_full") this.emergent("stranger_authority_too_large", "a stranger's device history was not held", from);
      }
      this.originProofs.set(verified, verified);
      return verified;
    };
    return this.devices ? this.devices.serialize(from, verify) : verify();
  }

  get clock(): Clock { return this.options.clock; }
  get ids(): IdSource { return this.options.ids; }

  async loadSyncView(): Promise<void> {
    if (!this.sync) {
      const record = await this.syncStore.fieldRecord("own_profile");
      if (record) await this.applySyncView([record]);
      return;
    }
    const { records } = await this.syncStore.initialize({
      own_profile: { ...this.profile, avatar: this.profile.avatar ?? null, accent: this.profile.accent ?? null },
      peer_settings: {
        audience: this.chosen.presence, relay_policy: this.relayPolicy,
        ...(this.chosen.requests === undefined ? {} : { requests: this.chosen.requests }),
      },
    });
    await this.applySyncView(records);
  }

  async applySyncView(records: readonly SyncRecord[]): Promise<void> {
    for (const { kind, record } of records) {
      if (kind === "own_profile") {
        const { status, ...profile } = profileFields.parse(Object.fromEntries(
          Object.entries(record).filter(([key]) => Object.hasOwn(profileFields.shape, key)),
        ));
        Object.assign(this.profile, profile);
        Object.assign(this.intro, profile);
        if (status !== undefined) this.status = status;
        this.timers.status();
      } else if (kind === "peer_settings") {
        const { relay_policy, audience, requests } = settingsFields.parse(Object.fromEntries(
          Object.entries(record).filter(([key]) => Object.hasOwn(settingsFields.shape, key)),
        ));
        this.relayPolicy = relay_policy ?? this.relayPolicy;
        this.storeSettings({ presence: audience, requests });
        await this.projectAnswers();
      } else if (kind !== "device_activity") {
        const party = kind === "friend_edge" ? record.peer_key : kind === "pending_request" ? record.from : record.to;
        const text = typeof party === "object" && party !== null && "key" in party ? party.key : party;
        if (typeof text === "string") {
          const key = parsePeerKey(text);
          if (key.ok && key.peer_key !== this.key) {
            await this.remember(key.peer_key);
            if (kind === "friend_edge") await this.devices?.adopt(key.peer_key);
          }
        }
      }
    }
    this.presence.ensureTicking();
    this.options.onChange?.();
  }

  /** takes the person's settings and applies the app's locks over them. */
  storeSettings(change: Partial<SettingValues>): void {
    for (const [key, value] of Object.entries(change)) if (value !== undefined) Object.assign(this.chosen, { [key]: value });
    const locks = this.options.settings?.locks;
    const { presence = this.audience, reachability = this.reachability, requests } = this.chosen;
    this.audience = lockedValue("presence", presence, locks);
    this.reachability = lockedValue("reachability", reachability, locks);
    this.requests = locks?.requests?.value ?? requests;
  }

  /** writes the request answer into the stored social policy, when it changes it. */
  async projectAnswers(): Promise<void> {
    const requests = this.requests;
    if (requests === undefined) return;
    const tx = await this.store.begin();
    try {
      const { policy } = await tx.load(scopeFor(this.key, [], ["social_policy"]));
      const next = projectPolicy(policy, requests);
      if (next !== policy) {
        const record = { ...next, rev: policy.rev + 1, updated_at: this.clock.now() };
        await tx.apply({ operations: [{ op: "upsert", record: { kind: "social_policy", record } }], claim: null, rateWindows: [], policyTrace: [] });
      }
      await tx.commit();
    } catch (error) {
      await tx.rollback().catch(() => undefined);
      throw error;
    }
  }

  async writeSyncFields(kind: "own_profile" | "peer_settings", change: Record<string, unknown>): Promise<void> {
    const next = await this.syncStore.writeFields(kind, change);
    if (!next) return;
    await this.applySyncView([next]);
    if (this.sync) this.track(this.sync.push([next]));
  }

  /** records that this device is in use now, and tells the siblings it has synced with. */
  async writeActivity(): Promise<void> {
    if (!this.sync) return;
    const next = await this.syncStore.writeActivity({
      lastActiveAt: this.clock.now(), app: this.versions.agent ?? null, platform: this.options.sync?.platform ?? "other",
    });
    this.options.onChange?.();
    await this.sync.push([next]);
  }

  emergent(code: string, detail: string, peer?: PeerKey, item: string | null = null): void {
    this.options.onEmergent?.({ code, detail });
    if (peer !== undefined && this.trace.active) this.trace.emit({ kind: "dropped", code, peer, item });
  }

  describe(error: SocialError): string {
    if (error.code === "invalid_record") return `${error.field}: ${error.reason}`;
    if (error.code === "store") return `${error.error.code}: ${error.error.detail}`;
    if (error.code === "origin_proof") return `a friend message was dropped: ${error.reason}`;
    return error.operation;
  }

  /** runs work whose end nobody awaits; `settled` lets a caller wait for all of it. */
  track(work: Promise<unknown>): Promise<void> {
    const done = work.catch((error: unknown) => {
      this.emergent("background_error", error instanceof Error ? error.message : String(error));
    }).finally(() => { this.background.delete(done); });
    this.background.add(done);
    return done.then(() => undefined);
  }

  async settled(): Promise<void> {
    while (this.background.size > 0) await Promise.allSettled([...this.background]);
  }

  /** every peer the store has a record about. */
  peers(): readonly PeerKey[] { return [...this.known]; }

  /** every peer the store has a record about, plus any named here. */
  read(extra: readonly PeerKey[] = []): Promise<SocialSnapshot> {
    return this.readScope(scopeFor(this.key, [...this.known, ...extra]));
  }

  private async readScope(scope: SocialScope): Promise<SocialSnapshot> {
    const tx = await this.store.begin();
    try {
      return await tx.load(scope);
    } finally {
      await tx.rollback();
    }
  }

  readSender(peer: PeerKey, includeOutbound = false): Promise<SocialSnapshot> {
    return this.readScope(scopeFor(this.key, [peer], includeOutbound
      ? ["friend_edge", "outbound_request"] : ["friend_edge"]));
  }

  async loadPeers(): Promise<void> {
    const tx = await this.store.begin();
    try {
      for (const record of await tx.listOpaque(PEER_KIND, DEFAULT_RECORD_LIMITS)) {
        const peer = parsePeerKey(record.id);
        if (peer.ok) this.known.add(peer.peer_key);
      }
    } finally {
      await tx.rollback();
    }
  }

  /** records that a peer has stored data, so later reads include it. */
  async remember(peer: PeerKey): Promise<void> {
    if (this.known.has(peer)) return;
    const tx = await this.store.begin();
    try {
      const now = this.clock.now();
      const id = RecordIdSchema.parse(peer);
      const existing = await tx.loadOpaque(PEER_KIND, id, DEFAULT_RECORD_LIMITS);
      if (existing === null) {
        await tx.compareExchangeOpaque(PEER_KIND, id, null, {
          recordKind: PEER_KIND,
          id,
          revision: 0,
          updatedAt: now,
          deletedAt: null,
          version: 1,
          value: { peer },
        }, DEFAULT_RECORD_LIMITS);
        await tx.commit();
      } else {
        await tx.rollback();
      }
      if (!this.known.has(peer)) {
        this.known.add(peer);
        this.options.onChange?.();
      }
    } catch (error) {
      await tx.rollback().catch(() => undefined);
      throw error;
    }
  }

  private async execute(
    effects: readonly Effect[],
    onSendError?: (error: unknown) => void,
  ): Promise<readonly EffectReport[]> {
    const reports: EffectReport[] = [];
    for (const effect of effects) {
      const kind = effect.kind as { type?: string; to?: string; message?: WireBody };
      const to = kind.to === undefined ? undefined : parsePeerKey(kind.to);
      let sent = false;
      try {
        sent = kind.type === "send" && to?.ok === true && kind.message !== undefined &&
          await this.send(to.peer_key, kind.message, onSendError !== undefined) !== "failed";
      } catch (error) {
        onSendError?.(error);
        this.emergent("send_error", error instanceof Error ? error.message : String(error));
      }
      if (!sent) this.emergent("send_failed", `effect ${effect.id} was not delivered`);
      reports.push({
        type: "executed",
        receipt: { effectId: effect.id, status: sent ? "completed" : "failed" },
      });
    }
    return reports;
  }
}
