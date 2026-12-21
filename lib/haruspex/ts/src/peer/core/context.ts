// the shared state of one open peer core: ports, the service, the known-peer index and the
// background-work tracker. the other files in this directory are functions over this context.

import { parsePeerKey, type PeerKey } from "../../identity/index.js";
import { decodeFriendzMessage, encodeMessage } from "../../protocol/codec.js";
import { DEFAULT_RECORD_LIMITS } from "../../record/extra.js";
import type {
  Effect,
  EffectReport,
  SocialError,
  SocialSnapshot,
  SocialStore,
} from "../../social/contracts.js";
import type { Introduction } from "../../social/decision.js";
import { SocialService } from "../../social/service.js";
import type { EffectExecutor } from "../../social/service-support.js";
import type { WireBody } from "../../social/wire-messages.js";
import type { SenderProfile } from "../../social/wire-messages.js";
import { RecordIdSchema } from "../../social/primitives.js";
import type { Transport } from "../../transport/ports.js";
import type { Clock, IdSource } from "../ports.js";
import { PEER_CORE_CALLER, scopeFor } from "./ids.js";
import { serializeStore } from "./lock.js";

export interface PeerDirectory {
  nameOf(key: PeerKey): string | undefined;
  keyOf(name: string): PeerKey | undefined;
}

/** a non-capability finding the peer saw at runtime: something dropped, unsent or unsupported. */
export interface EmergentItem {
  readonly code: string;
  readonly detail: string;
}

export interface CoreContextOptions {
  readonly identity: {
    readonly key: PeerKey;
    readonly card: { readonly displayName: string; readonly bio: string };
  };
  readonly store: SocialStore;
  readonly transport: Transport;
  readonly clock: Clock;
  readonly ids: IdSource;
  readonly directory?: PeerDirectory;
  readonly onEmergent?: (item: EmergentItem) => void;
}

export interface Timers {
  /** brings retry and expiry timers in line with the stored records. */
  reconcile(): Promise<void>;
  /** resends live outbound requests to a peer that just proved reachable. */
  flush(peer: PeerKey): Promise<void>;
  close(): void;
}

const PEER_KIND = "peer_core_peer";

export class CoreContext {
  readonly key: PeerKey;
  readonly store: SocialStore;
  readonly service: SocialService;
  readonly intro: Introduction;
  readonly profile: SenderProfile;
  timers!: Timers;
  private readonly known = new Set<PeerKey>();
  private readonly background = new Set<Promise<unknown>>();
  private readonly findings: EmergentItem[] = [];

  constructor(readonly options: CoreContextOptions) {
    this.key = options.identity.key;
    this.store = serializeStore(options.store);
    const { displayName, bio } = options.identity.card;
    this.profile = { name: displayName, bio };
    this.intro = {
      name: displayName, bio, avatar: null, accent: null, message: null, via: null, vouchedBy: null,
    };
    const executor: EffectExecutor = { execute: (effects) => this.execute(effects) };
    this.service = new SocialService({
      store: this.store,
      caller: PEER_CORE_CALLER,
      effects: executor,
      localProfile: this.profile,
    });
  }

  get clock(): Clock { return this.options.clock; }
  get ids(): IdSource { return this.options.ids; }

  emergent(code: string, detail: string): void {
    const item = { code, detail };
    this.findings.push(item);
    this.options.onEmergent?.(item);
  }

  emergentItems(): readonly EmergentItem[] { return this.findings; }

  describe(error: SocialError): string {
    if (error.code === "invalid_record") return `${error.field}: ${error.reason}`;
    if (error.code === "store") return `${error.error.code}: ${error.error.detail}`;
    return error.operation;
  }

  /** runs work whose end nobody awaits; `settled` lets a caller wait for all of it. */
  track(work: Promise<unknown>): void {
    const done = work.catch((error: unknown) => {
      this.emergent("background_error", error instanceof Error ? error.message : String(error));
    }).finally(() => { this.background.delete(done); });
    this.background.add(done);
  }

  async settled(): Promise<void> {
    while (this.background.size > 0) await Promise.allSettled([...this.background]);
  }

  /** the peer a command argument names: a cast name through the directory, or a key. */
  resolvePeer(value: unknown): PeerKey | undefined {
    if (typeof value !== "string") return undefined;
    const named = this.options.directory?.keyOf(value);
    if (named !== undefined) return named;
    const parsed = parsePeerKey(value);
    return parsed.ok ? parsed.peer_key : undefined;
  }

  nameOf(key: PeerKey): string {
    return this.options.directory?.nameOf(key) ?? key;
  }

  /** every peer the store has a record about. */
  peers(): readonly PeerKey[] { return [...this.known]; }

  /** every peer the store has a record about, plus any named here. */
  async read(extra: readonly PeerKey[] = []): Promise<SocialSnapshot> {
    const tx = await this.store.begin();
    try {
      return await tx.load(scopeFor(this.key, [...this.known, ...extra]));
    } finally {
      await tx.rollback();
    }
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
      this.known.add(peer);
    } catch (error) {
      await tx.rollback().catch(() => undefined);
      throw error;
    }
  }

  /** sends one body as one stream with one frame; true when the frame was handed to the transport. */
  async send(to: PeerKey, body: WireBody): Promise<boolean> {
    const dialed = await this.options.transport.dial(to);
    if (!dialed.ok) return false;
    try {
      await dialed.stream.send(encodeMessage(decodeFriendzMessage(body)));
      return true;
    } catch {
      return false;
    } finally {
      dialed.stream.close();
    }
  }

  private async execute(effects: readonly Effect[]): Promise<readonly EffectReport[]> {
    const reports: EffectReport[] = [];
    for (const effect of effects) {
      const kind = effect.kind as { type?: string; to?: string; message?: WireBody };
      const to = kind.to === undefined ? undefined : this.resolvePeer(kind.to);
      const sent = kind.type === "send" && to !== undefined && kind.message !== undefined &&
        await this.send(to, kind.message);
      if (!sent) this.emergent("send_failed", `effect ${effect.id} was not delivered`);
      reports.push({
        type: "executed",
        receipt: { effectId: effect.id, status: sent ? "completed" : "failed" },
      });
    }
    return reports;
  }
}
