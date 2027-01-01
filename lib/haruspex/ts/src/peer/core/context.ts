// the shared state of one open peer core: ports, the service, the known-peer index and the
// background-work tracker. the other files in this directory are functions over this context.

import type { LinkWire } from "../../devices/link/wire.js";
import type { AvatarStore } from "../../avatar/ports.js";
import type { DeviceOp, DeviceOptions } from "../../devices/ops.js";
import { parsePeerKey, type PeerKey } from "../../identity/index.js";
import { memoizeVerify } from "../../identity/memoize-verify.js";
import type { Signer } from "../../identity/signing.js";
import { verifySignature } from "../../identity/verify-signature.js";
import { createSocialInboxStore } from "../../inbox/social-store.js";
import type { FeatureMap } from "../../protocol/features.js";
import { DEFAULT_RECORD_LIMITS } from "../../record/extra.js";
import type { RelayHub } from "../../relay/hub.js";
import type { RelayItems, RelayMessage, RelayPut } from "../../relay/messages.js";
import { DEFAULT_RELAY_POLICY, type RelayPolicy, type RelayStore, type RelayTarget } from "../../relay/ports.js";
import type { SealTicketsMessage } from "../../seal/tickets.js";
import type {
  Effect,
  EffectReport,
  SocialError,
  SocialTransaction,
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
import type { DialResult, Stream, Transport } from "../../transport/ports.js";
import type { Clock, IdSource, PeerFinding } from "../ports.js";
import type { GroupPort } from "../groups.js";
import type { OutboxFailure, OutboxResult, RetrySchedule } from "../outbox.js";
import type { Cancel } from "../ports.js";
import type { createOutbox } from "./outbox.js";
import { PEER_CORE_CALLER, scopeFor } from "./ids.js";
import { serializeStore } from "./lock.js";
import type { FriendProof } from "./proof.js";
import { createDeviceDirectory } from "./devices/directory.js";
import { createDeviceExchange } from "./devices/exchange.js";
import { DialMeter } from "./dial-meter.js";
import type { createTrace } from "./trace.js";
import { createInboundBudget, type InboundBudgetOptions } from "./reachability/budget.js";
import { createAppData } from "./app-data.js";
import type { AppAccessStatus } from "../joined-apps/schema.js";
import { createSyncHandler, type DeviceSyncOptions, type SyncFinding } from "../../sync/handler.js";
import { createSyncStore } from "../../sync/store.js";
import { profileFields, settingsFields } from "../../sync/records.js";
import type { InboxEntry, NotificationContext, NotificationPolicy } from "../../inbox/read-model/contracts.js";
import { notificationPolicy } from "../../inbox/read-model/schema.js";
import { entry } from "./notifications/entry.js";
import { personView } from "../projections.js";
import type { SyncRecord } from "../../sync/merge.js";
import type { AvatarExchange } from "./avatar/port.js";
import { createVersionGate, type VersionOptions } from "./version/gate.js";
import { REQUEST_DAY_MS, resolveLimits, type SocialLimits } from "../../social/core/limits.js";
import type { ConsentOptions } from "../apps.js";
import type { CiphertextCarrier, PeerChatOptions } from "../chat.js";
import { pairThread, type parse as parseChatContent } from "./chat/content.js";
import type { KnockOptions, KnockService } from "../access.js";
import type { LocalAdminAuthority } from "../admin.js";
import {
  lockedValue, projectPolicy, type KnocksAnswer, type RequestsAnswer, type SettingLocks, type SettingValues,
} from "./settings/rules.js";

/** a non-capability finding the peer saw at runtime: something dropped, unsent or unsupported. */
export type EmergentItem = PeerFinding & {
  readonly sync?: SyncFinding;
};

export interface CoreContextOptions extends VersionOptions, ConsentOptions, KnockOptions {
  readonly adminAuthority?: LocalAdminAuthority;
  readonly identity: {
    readonly key: PeerKey;
    readonly card: {
      readonly displayName: string; readonly bio: string;
      readonly avatar?: string | null; readonly accent?: number | null; readonly status?: ProfileStatus | null;
    };
  };
  readonly store: SocialStore;
  readonly transport: Transport & {
    /** optional transport signal that the target identity can be dialed again. */
    subscribeReachable?(listener: (target: PeerKey) => void | Promise<void>): Cancel;
  };
  /** signs for this device; with devices configured, its key matches the transport key. */
  readonly signer: Signer;
  readonly clock: Clock;
  readonly ids: IdSource;
  readonly onEmergent?: (item: EmergentItem) => void;
  readonly onChange?: () => void;
  readonly onInboxEntry?: (entry: InboxEntry) => void;
  readonly onChatSound?: (entry: InboxEntry) => void;
  /** receives new failures; the failed row remains readable after restart. */
  readonly onOutboxFailure?: (entry: OutboxFailure) => void;
  /** heartbeat interval, stale timeout and the starting audience. */
  readonly presence?: PresenceOptions;
  readonly reachability?: Reachability;
  readonly inboundBudget?: InboundBudgetOptions;
  readonly devices?: DeviceOptions;
  /** needs: peer.wipe - the host deletes this device's data; without this port, erase is refused. */
  readonly wipe?: () => Promise<void>;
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
  readonly settings?: { readonly locks?: SettingLocks; readonly requests?: RequestsAnswer; readonly knocks?: KnocksAnswer };
  /**
   * the app's limits over the defaults; each value is kept within its policy floor and ceiling
   * (see `social/core/limits.ts`). the effective limits are in `snapshot.limits`.
   */
  readonly limits?: Partial<SocialLimits>;
  /** when outbox items are tried again, unless a kind sets its own; a relay hub retries held friend
   * statements on it too. defaults to the outbox's standard schedule. */
  readonly retry?: RetrySchedule;
  /** sealed chat; without it chat answers `unavailable` and never sends plaintext. */
  readonly chat?: PeerChatOptions;
  /** the content reader used to replay items after a reader upgrade. */
  readonly chatReader?: { readonly version: string; readonly parse: typeof parseChatContent };
  /**
   * holding items for friends and handing ours to relays when a peer is offline; without it this
   * peer neither offers nor uses relay-items. `outbox` keeps undelivered outcomes (memory when absent).
   */
  readonly relay?: {
    readonly store: RelayStore;
    readonly policy?: RelayPolicy;
    readonly outbox?: RelayStore;
    /** app ids this relay advertises; omitted retains the unrestricted reply. */
    readonly hostedApps?: readonly string[];
    /** friend relay or hub, the class table and the hook naming a storing identity's class. */
    readonly hub?: RelayHub;
    /** the authority's side of sealed admission copies; without it this peer pulls none. */
    readonly admission?: RelayAdmission;
  };
}

/**
 * an authority's sealed admission copies, kept by the host that owns its resources: the sealing
 * keys per hosted app, delegated to a relay hub, and the knock path a copy enters once opened.
 */
export interface RelayAdmission {
  /** keeps the sealing keys live for the app relays in use; the relay hubs whose copies to pull. */
  refresh(relays: readonly { readonly app: string; readonly key: PeerKey }[]): Promise<readonly PeerKey[]>;
  /** one copy pulled from `hub`: true when done with it, false to leave it held for a later pull. */
  receive(hub: PeerKey, item: RelayItems["items"][number]): Promise<boolean>;
}

/** how a send ended: on the target's stream, held by a relay, or neither. */
export type Delivery = "direct" | "relayed" | "failed";

export interface RelayExchange {
  send(message: RelayMessage): Promise<void>;
  reply(): Promise<RelayMessage | undefined>;
}

/** a relay item whose payload is already sealed for its target. */
export interface PreparedItem {
  readonly kind: string;
  readonly suite: string;
  readonly target: RelayTarget;
  readonly slot?: string;
  /** kinds without a default ttl use their signed deadline instead. */
  readonly ttlMs: number;
  readonly app?: string;
  readonly payload: Uint8Array;
  readonly proof?: RelayPut["proof"];
}

export interface Sealed {
  /** the carrier items leave by when the host gives none: direct, else the relays. */
  readonly carrier: CiphertextCarrier;
  /** learns an identity's active devices and trades tickets with devices the seal lacks. */
  sync(identity: PeerKey): Promise<void>;
  startSync(identity: PeerKey): void;
  tick(): Promise<void>;
  receive(item: { readonly kind: string; readonly payload: string; readonly suite?: string; readonly slot?: string }): Promise<boolean>;
  send(to: PeerKey, contentType: string, body: Uint8Array): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>;
  /** answers one ticket frame from `device` of `from`. */
  answer(from: PeerKey, device: PeerKey, stream: Stream, message: SealTicketsMessage): Promise<void>;
}

export interface Relay {
  /** the features this peer offers in hello and hello-ok. */
  readonly features: FeatureMap;
  /** a peer proved reachable: push our outbox to it, and what we hold for it when it is a friend or a relay. */
  arrived(peer: PeerKey, device: PeerKey): Promise<void>;
  /** `carried`: signed device history the puller sent on this session to claim `peer`. */
  servePull(peer: PeerKey, device: PeerKey, session: RelayExchange, carried?: readonly DeviceOp[]): Promise<void>;
  /** the history `device` carried proves it a live device of `identity`; nothing is kept. */
  provesCarried(identity: PeerKey, device: PeerKey, carried: readonly DeviceOp[]): Promise<boolean>;
  /** serves the sealed admission copies held for the dialling `device`, and nothing else. */
  serveAdmission(device: PeerKey, session: RelayExchange): Promise<void>;
  refresh(): Promise<void>;
  refreshAppsForRelay(relay: PeerKey): Promise<void>;
  refreshAppProvider(app: string, relay: PeerKey): Promise<void>;
  /** hands a friend statement its target did not take to up to three of this peer's own relay hubs,
   * signed again as the trimmed hub copy (name and message only); true when one holds it. */
  handOff(binding: SocialOriginBinding, authority?: FriendProof["authority"]): Promise<boolean>;
  /** hands a prepared item to up to three relays now; the apps whose relay stored it. */
  handOffItem(item: PreparedItem): Promise<string[]>;
  /** keeps a prepared item in the outbox until one relay acks it or its ttl ends. */
  enqueue(item: PreparedItem): Promise<OutboxResult>;
  /** announces this peer and starts watching for long gaps. */
  start(): void;
  close(): void;
}

export interface Timers {
  /** brings expiry timers in line with the stored records. */
  reconcile(): Promise<void>;
  retainRequests(): Promise<void>;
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
  readonly inbox: ReturnType<typeof createSocialInboxStore>;
  readonly service: SocialService;
  readonly silentService: SocialService;
  readonly inboundBudget: ReturnType<typeof createInboundBudget>;
  readonly appData: ReturnType<typeof createAppData>;
  appAccess!: {
    check(authority: string, app: string, joinedOnly?: boolean): Promise<AppAccessStatus>;
    arrived(authority?: PeerKey): void;
    settled(): Promise<boolean>;
    close(): void;
  };
  readonly friends: FriendEdgeService;
  readonly intro: Introduction;
  readonly profile: SenderProfile;
  /** the own status as synced; it never goes into the introduction a stranger sees. */
  status: ProfileStatus | null = null;
  /** the own mutuals key as synced between own devices; only accepted friends get it. */
  mutualsKey?: string;
  readonly syncStore: ReturnType<typeof createSyncStore>;
  readonly sync?: ReturnType<typeof createSyncHandler>;
  avatars!: AvatarExchange;
  groups!: GroupPort;
  knocksAccess!: KnockService;
  outbox!: ReturnType<typeof createOutbox>;
  notificationPolicy?: NotificationPolicy;
  notificationContext: NotificationContext = { focused: false };
  private viewingTail: Promise<void> = Promise.resolve();
  readonly devices?: ReturnType<typeof createDeviceDirectory>;
  retired = false;
  onRetired?: () => void;
  readonly deviceExchange?: ReturnType<typeof createDeviceExchange>;
  readonly versions: ReturnType<typeof createVersionGate>;
  send!: (to: PeerKey, body: WireBody, explicit?: boolean) => Promise<Delivery>;
  timers!: Timers;
  presence!: Presence;
  relay!: Relay;
  sealed?: Sealed;
  /** the chat side of a friendship ending or starting again. */
  conversation!: {
    end(peer: PeerKey, remove: boolean, at: number): Promise<void>;
    line(peer: PeerKey, text: "ended" | "again", at?: number): Promise<void>;
    clearUntil(thread: string, until: number): Promise<void>;
    /** a waiting restored friend was dropped: what was queued for them is discarded unsent. */
    discard(peer: PeerKey): Promise<void>;
  };
  links?: LinkIntake;
  /** the settings as the person chose them; `audience`, `reachability` and `requests` are them with the app's locks. */
  readonly chosen: Partial<SettingValues>;
  audience: PresenceAudience;
  reachability: Reachability = "nobody";
  requests?: RequestsAnswer;
  knocks: KnocksAnswer = "friends";
  relayPolicy: RelayPolicy;
  relayUse: Readonly<Record<string, "use" | "off">> = {};
  readonly limits: SocialLimits;
  private readonly known = new Set<PeerKey>();
  private readonly background = new Set<Promise<unknown>>();
  private readonly originProofs = new WeakMap<object, VerifiedSocialOrigin>();
  private readonly dialMeter: DialMeter;

  withNotificationContext<T>(work: () => Promise<T>): Promise<T> {
    const result = this.viewingTail.then(work);
    this.viewingTail = result.then(() => undefined, () => undefined);
    return result;
  }

  announcingRetirement = false;

  async freezeIfRetired(): Promise<boolean> {
    if (this.retired) return true;
    if ((await this.devices?.readOwn())?.set?.retired && !this.retired) {
      this.retired = true;
      if (!this.announcingRetirement) this.onRetired?.();
    }
    return this.retired;
  }

  async dial(to: PeerKey, identity = to): Promise<DialResult> {
    if (!this.retired || this.announcingRetirement) {
      this.dialMeter.record(identity);
      const result = await this.options.transport.dial(to);
      if (!this.retired || this.announcingRetirement) return result;
      if (result.ok) result.stream.close();
    }

    return { ok: false, error: { kind: "refused", detail: "this identity is retired" } };
  }

  constructor(readonly options: CoreContextOptions, readonly trace: ReturnType<typeof createTrace>) {
    if (options.devices) {
      this.options = { ...options, devices: { ...options.devices, verify: memoizeVerify(options.devices.verify ?? verifySignature) } };
    }
    this.key = options.identity.key;
    const { devices, sync, signer, transport, clock } = this.options;
    this.dialMeter = new DialMeter(clock);
    if (devices && (devices.identity !== this.key || signer.key !== transport.self)) {
      throw new Error("device identity or transport signer does not match peer options");
    }
    if (sync && !devices) throw new Error("device sync requires device options");
    if (devices) {
      this.devices = createDeviceDirectory(this, devices);
      this.deviceExchange = createDeviceExchange(this, devices);
    }
    this.versions = createVersionGate(options, () => this.relay.features, (peer, verdict) => {
      if (verdict.kind === "update-required") options.onInboxEntry?.(entry(`version:${peer}:${verdict.min}`, {
        kind: "security", createdAt: clock.now(), from: personView(peer, undefined),
        summary: { key: "policy-update-required-detail", values: { version: verdict.min } },
      }));
      options.onChange?.();
    });
    this.audience = options.presence?.audience ?? DEFAULT_PRESENCE_AUDIENCE;
    this.chosen = { presence: this.audience };
    this.relayPolicy = options.relay?.policy ?? DEFAULT_RELAY_POLICY;
    this.limits = resolveLimits(options.limits);
    this.store = serializeStore(options.store, options.onChange, sync ? () => {
      const { scope, prepare, stampWritten } = this.syncStore;
      return { scope, prepare, stampWritten, pushed: (records) => { this.track(this.sync!.push(records)); } };
    } : undefined);
    this.inbox = createSocialInboxStore(this.store, { onAppChange: options.onChange, onItemChange: options.onChange });
    const { displayName, bio, avatar = null, accent = null, status = null } = options.identity.card;
    this.profile = { name: displayName, bio, avatar, accent };
    this.status = status;
    this.intro = {
      name: displayName, bio, avatar, accent, message: null, via: null, vouchedBy: null,
    };
    this.syncStore = createSyncStore(this.store, clock, this.key, transport.self);
    if (sync && devices) {
      this.sync = createSyncHandler(devices, sync, { self: transport.self, dial: (to) => this.dial(to, devices.identity) }, clock, this.syncStore, {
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
        applied: async (records, endings) => {
          await this.applySyncView(records);
          for (const { kind, record } of records) {
            if (kind === "chat_clear" && typeof record.id === "string" && typeof record.at === "number") {
              await this.conversation.clearUntil(record.id, record.at);
            }
          }
          for (const { peer, at } of endings) {
            const clearedAt = await this.syncStore.chatClearAt(pairThread(this.key, peer));
            if (clearedAt === undefined || clearedAt < at) await this.conversation.line(peer, "ended", at);
          }
          if (records.some(({ kind }) => kind === "own_profile" || kind === "friend_edge")) {
            this.track(this.avatars.cleanup());
          }
        },
        connected: (peer, avatar) => { this.track(this.avatars.synced(peer, avatar)); },
        authorityChanged: () => this.freezeIfRetired(),
        serialize: work => this.devices!.serialize(this.key, work),
      }, async () => (await this.devices!.active(this.key)).filter((key) => key !== transport.self));
    }
    this.service = this.createService(false);
    this.silentService = this.createService(true);
    this.inboundBudget = createInboundBudget(options.clock, options.inboundBudget);
    this.appData = createAppData(options.clock);
    this.friends = new FriendEdgeService({ store: this.store, caller: PEER_CORE_CALLER });
  }

  private createService(silent: boolean): SocialService {
    const executor: EffectExecutor = {
      execute: (effects) => silent
        ? Promise.resolve(effects.map(({ id }) => ({
            type: "executed", receipt: { effectId: id, status: "failed" },
          })))
        : this.execute(effects),
    };
    return new SocialService({
      store: this.store,
      caller: PEER_CORE_CALLER,
      effects: executor,
      localProfile: this.profile,
      suppressRequest: (tx, peer, now) => this.isIgnoredIdentity(peer, now, tx),
      originVerifier: {
        verify: (proof) => typeof proof === "object" && proof !== null
          ? this.originProofs.get(proof) ?? null : null,
      },
    });
  }

  /** also used by access intake once it verifies the requester identity. */
  isIgnoredIdentity(peer: PeerKey, now = this.clock.now(), tx?: SocialTransaction): Promise<boolean> {
    return this.syncStore.isIgnored(peer, now - this.limits.ignoredIdentityRetentionDays * REQUEST_DAY_MS, tx);
  }

  requestSuppressed(): void {
    this.options.onEmergent?.({ code: "requests_suppressed", count: 1, detail: "1 request suppressed" });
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
      const settings = await this.syncStore.fieldRecord("peer_settings");
      const policy = notificationPolicy.safeParse(settings?.record.notification_policy);
      if (policy.success) this.notificationPolicy = policy.data;
      const relayUse = settingsFields.shape.relay_use.safeParse(settings?.record.relay_use);
      if (relayUse.success) this.relayUse = relayUse.data ?? {};
      return;
    }
    const { records } = await this.syncStore.initialize({
      own_profile: { ...this.profile, ...(this.status !== null && { status: this.status }) },
      peer_settings: {
        audience: this.chosen.presence, relay_use: this.relayUse,
        ...(this.chosen.requests === undefined ? {} : { requests: this.chosen.requests }),
      },
    });
    await this.applySyncView(records);
  }

  async applySyncView(records: readonly SyncRecord[]): Promise<void> {
    for (const { kind, record } of records) {
      if (kind === "own_profile") {
        const { status, mutuals_key, ...profile } = profileFields.parse(Object.fromEntries(
          Object.entries(record).filter(([key]) => Object.hasOwn(profileFields.shape, key)),
        ));
        Object.assign(this.profile, profile);
        Object.assign(this.intro, profile);
        if (status !== undefined) this.status = status;
        if (mutuals_key) this.mutualsKey = mutuals_key;
        this.timers.status();
      } else if (kind === "peer_settings") {
        const { relay_use, audience, requests } = settingsFields.parse(Object.fromEntries(
          Object.entries(record).filter(([key]) => key !== "notification_policy" && key !== "knocks" && Object.hasOwn(settingsFields.shape, key)),
        ));
        const policy = notificationPolicy.safeParse(record.notification_policy);
        if (policy.success) this.notificationPolicy = policy.data;
        if (relay_use) this.relayUse = relay_use;
        const knocks = settingsFields.shape.knocks.safeParse(record.knocks);
        this.storeSettings({ presence: audience, requests, ...(knocks.success ? { knocks: knocks.data } : {}) });
        await this.projectAnswers();
      } else if (kind === "friend_edge" || kind === "pending_request" || kind === "outbound_request") {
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
    const { presence = this.audience, reachability = this.reachability, requests, knocks = this.knocks } = this.chosen;
    this.audience = lockedValue("presence", presence, locks);
    this.reachability = lockedValue("reachability", reachability, locks);
    this.requests = locks?.requests?.value ?? requests;
    this.knocks = lockedValue("knocks", knocks, locks);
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

  async setRelayUse(app: string, use: "use" | "off"): Promise<{ readonly ok: true } | { readonly ok: false; reason: "not_found" | "failed"; detail: string }> {
    const registered = await this.inbox.getApp(app);
    if (!registered.ok) return { ok: false, reason: "failed", detail: "app registry unavailable" };
    if (registered.value === null) return { ok: false, reason: "not_found", detail: "app is not registered" };
    await this.writeSyncFields("peer_settings", { relay_use: { ...this.relayUse, [app]: use } });
    this.options.onChange?.();
    return { ok: true };
  }

  /** records that this device is in use now and which app it runs, and tells the siblings it has synced with. */
  async writeActivity(): Promise<void> {
    if (!this.sync) return;
    const app = this.options.sync?.app;
    // a malformed app from the host must not stop the activity entry.
    const look = app && await this.syncStore.writeAppearance(this.options.transport.self, { app }).catch((error: unknown) => {
      this.emergent("device_app_invalid", error instanceof Error ? error.message : String(error));
    });
    const next = await this.syncStore.writeActivity({
      lastActiveAt: this.clock.now(), app: this.versions.agent ?? null, platform: this.options.sync?.platform ?? "other",
    });
    this.options.onChange?.();
    await this.sync.push(look ? [look, next] : [next]);
  }

  emergent(code: string, detail: string, peer?: PeerKey, item: string | null = null): void {
    this.options.onEmergent?.({ code, detail });
    if (peer !== undefined && this.trace.active) this.trace.emit({ kind: "dropped", code, peer, item });
  }

  describe(error: SocialError): string {
    if (error.code === "invalid_record") return `${error.field}: ${error.reason}`;
    if (error.code === "store") return `${error.error.code}: ${error.error.detail}`;
    if (error.code === "origin_proof") return `a friend message was dropped: ${error.reason}`;
    if (error.code === "request_suppressed") return "request suppressed";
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

  private async execute(effects: readonly Effect[]): Promise<readonly EffectReport[]> {
    const reports: EffectReport[] = [];
    for (const effect of effects) {
      const kind = effect.kind as { type?: string; to?: string; message?: WireBody };
      const to = kind.to === undefined ? undefined : parsePeerKey(kind.to);
      let sent = false;
      try {
        sent = kind.type === "send" && to?.ok === true && kind.message !== undefined &&
          await this.send(to.peer_key, kind.message) !== "failed";
      } catch (error) {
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
