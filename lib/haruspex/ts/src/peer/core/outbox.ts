import { z } from "zod";
import { logger } from "../../log.js";

import { peerKeyText } from "../../devices/schema.js";
import { parsePeerKey, type PeerKey } from "../../identity/index.js";
import { DEFAULT_RECORD_LIMITS } from "../../record/extra.js";
import type { OpaqueSocialRecord, SocialStore, SocialTransaction } from "../../social/core/contracts.js";
import { checkLimit, REQUEST_DAY_MS, type SocialLimits } from "../../social/core/limits.js";
import { RecordIdSchema, UnixMillisSchema } from "../../social/core/primitives.js";
import {
  DEFAULT_RETRY_SCHEDULE,
  type OutboxChanged, type OutboxCounts, type OutboxDelivery, type OutboxDraft, type OutboxFailure, type OutboxItem,
  type OutboxKind, type OutboxResult, type PeerOutbox, type RetrySchedule,
} from "../outbox.js";
import type { Cancel, Clock } from "../ports.js";

export const OUTBOX_UNREACHABLE = "unreachable";
const kind = "peer_outbox";
const log = logger("peer.chat.outbox");
const recordLimits = DEFAULT_RECORD_LIMITS;
const integer = z.number().int().safe().nonnegative();
const stored = z.strictObject({
  id: RecordIdSchema, target: peerKeyText, kind: z.string().min(1), payloadRef: z.string().min(1),
  firstSentAt: UnixMillisSchema, attempts: integer, maxAttempts: integer.positive(),
  nextAttemptAt: UnixMillisSchema.nullable(), expiresAt: UnixMillisSchema, lastError: z.string().optional(),
  status: z.enum(["pending", "waiting", "delivered", "failed", "cancelled"]), automatic: integer,
});
type Stored = z.output<typeof stored>;
type Row = { row: OpaqueSocialRecord; body: Stored };
type Trigger = "scheduled" | "opportunistic" | "manual";
type Write = (tx: SocialTransaction, item: OutboxItem) => Promise<void>;
type Handler = OutboxKind & { cancel?: Write };
const active = (item: OutboxItem) => item.status === "pending" || item.status === "waiting";
const detail = (error: unknown) => error instanceof Error ? error.message : String(error);
const error = (reason: "not_found" | "invalid" | "expired" | "failed", detail: string) =>
  ({ ok: false, reason, detail } as const);
const ok = ({ automatic: _, ...value }: Stored) => ({ ok: true, value } as const);
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export const validRetrySchedule = ({ steps, phases, then }: RetrySchedule) =>
  [...steps, ...phases.map(({ every }) => every), then].every((value) => Number.isSafeInteger(value) && value > 0) &&
  phases.every(({ until }) => Number.isSafeInteger(until));

/** the wait after scheduled attempt `index` (0 for the first), made `age` ms after the first. */
export function retryDelay(schedule: RetrySchedule, index: number, age: number): number {
  return schedule.steps[index] ?? schedule.phases.find(({ until }) => age < until)?.every ?? schedule.then;
}

/** how many attempts fit in `range` ms when each runs on time; closed form, no loop per attempt. */
export function retryAttempts(schedule: RetrySchedule, range: number): number {
  let offset = 0;
  let count = 1;
  for (const ms of schedule.steps) {
    offset += ms;
    if (offset < range) count++;
  }
  for (const { every, until } of schedule.phases) {
    // attempts at offset + k * every while the one before ran before `until` and this one runs before `range`.
    const runs = Math.min(Math.ceil(Math.max(0, until - offset) / every), Math.floor(Math.max(0, range - offset - 1) / every));
    count += runs;
    offset += runs * every;
  }
  return count + Math.floor(Math.max(0, range - offset - 1) / schedule.then);
}

function parse(row: OpaqueSocialRecord): Row {
  const body = stored.parse(row.value);
  if (row.version !== 1 || row.id !== body.id) throw new Error("invalid outbox record");
  return { row, body };
}

export function createOutbox(options: {
  store: SocialStore;
  clock: Clock;
  limits: SocialLimits;
  /** the peer's retry schedule; defaults to the outbox's standard one. */
  retry?: RetrySchedule;
  friend(tx: SocialTransaction, peer: PeerKey): Promise<boolean>;
  track(work: Promise<unknown>): Promise<void>;
  changed(event: OutboxChanged): void;
  failed(failure: OutboxFailure): void;
  attempted(item: OutboxItem): void;
}) {
  const { store, clock, limits } = options;
  const scheduleOf = (handler: OutboxKind) => handler.schedule ?? options.retry ?? DEFAULT_RETRY_SCHEDULE;
  if (options.retry !== undefined && !validRetrySchedule(options.retry)) throw new Error("invalid retry schedule");
  const handlers = new Map<string, Handler>();
  const inFlight = new Map<string, Promise<OutboxResult>>();
  const stopSends = new Map<string, () => void>();
  let cancelTimer: Cancel | undefined;
  let running = false;
  let armRevision = 0;

  async function transaction<T>(
    work: (tx: SocialTransaction) => Promise<T>, commit: (result: T) => boolean = () => false,
  ): Promise<T> {
    const tx = await store.begin();
    try {
      const result = await work(tx);
      if (commit(result)) await tx.commit();
      else await tx.rollback();
      return result;
    } catch (cause) {
      await tx.rollback().catch(() => undefined);
      throw cause;
    }
  }

  const list = async (tx: SocialTransaction) => (await tx.listOpaque(kind, recordLimits)).map(parse);
  const load = async (tx: SocialTransaction, id: string) => {
    const key = RecordIdSchema.safeParse(id);
    const row = key.success ? await tx.loadOpaque(kind, key.data, recordLimits) : null;
    return row === null ? undefined : parse(row);
  };
  const put = (tx: SocialTransaction, body: Stored, row?: OpaqueSocialRecord) =>
    tx.compareExchangeOpaque(kind, body.id, row?.revision ?? null, {
      recordKind: kind, id: body.id, value: body, version: 1, revision: (row?.revision ?? -1) + 1,
      updatedAt: clock.now(), deletedAt: null,
    }, recordLimits);

  function publish(item: OutboxItem, failed = false): void {
    options.changed({ type: "outbox.changed", item });
    if (failed) options.failed({ kind: "request-failed", item, action: "retry" });
  }

  async function insert(tx: SocialTransaction, draft: OutboxDraft): Promise<OutboxResult> {
    const handler = handlers.get(draft.kind);
    if (!handler) return error("invalid", "unknown outbox kind");
    const target = parsePeerKey(draft.target);
    if (!target.ok) return error("invalid", "invalid outbox target");
    const now = clock.now();
    const expiresAt = draft.expiresAt ?? now + (handler.expiresAfter ?? 30 * REQUEST_DAY_MS);
    const range = expiresAt - now;
    const maxAttempts = retryAttempts(scheduleOf(handler), range);
    const body = stored.safeParse({
      ...draft, target: target.peer_key, firstSentAt: now, attempts: 0, automatic: 0, expiresAt,
      maxAttempts: handler.maxAttempts ?? maxAttempts, nextAttemptAt: now, status: "pending",
    });
    if (!body.success || expiresAt <= now) return error("invalid", "invalid outbox item");
    const rows = await list(tx);
    if (rows.some(({ body }) => body.id === draft.id)) return error("invalid", "outbox id already exists");
    const pending = rows.filter(({ body }) => active(body) && body.expiresAt > now);
    const mine = pending.filter(({ body }) => body.target === target.peer_key).length;
    // a friend's first waiting item sits outside the shared cap, so a backlog to others (offline
    // friends, requests kept until answered) never starves a friend; storage stays under
    // outboxPending plus the friends limit.
    const shared = checkLimit(limits, "outboxPending", pending.length);
    const limited = (shared && (mine > 0 || !await options.friend(tx, target.peer_key)) ? shared : undefined) ??
      checkLimit(limits, "outboxPerTarget", mine);
    if (limited) return limited;
    await put(tx, body.data);
    return ok(body.data);
  }

  async function arm(): Promise<void> {
    const revision = ++armRevision;
    if (!running) return;
    const rows = await transaction(list);
    if (!running || revision !== armRevision) return;
    cancelTimer?.();
    const next = rows.reduce((at, { body }) => active(body) && !inFlight.has(body.id)
      ? Math.min(at, dueAt(body)) : at, Infinity);
    cancelTimer = Number.isFinite(next) ? clock.schedule(UnixMillisSchema.parse(next), () => {
      options.track(sweep("scheduled"));
    }) : undefined;
  }

  function dueAt(body: Stored): number {
    return Math.min(body.expiresAt, handlers.has(body.kind) ? body.nextAttemptAt ?? Infinity : Infinity);
  }

  async function attempt(id: string, trigger: Trigger): Promise<OutboxResult> {
    log.debug("attempt", "attempting outbox delivery", { trigger });
    const found = await transaction((tx) => load(tx, id));
    if (!found) return error("not_found", "no such outbox item");
    const { body } = found;
    if (!active(body) && (trigger !== "manual" || body.status !== "failed")) {
      return trigger === "manual" ? error("invalid", "outbox item is no longer retryable") : ok(body);
    }
    const now = clock.now();
    if (trigger === "scheduled" && dueAt(body) > now) return ok(body);
    if (body.expiresAt <= now) {
      if (active(body)) await finish(found, { status: "failed", lastError: "expired", nextAttemptAt: null });
      return error("expired", "outbox item expired");
    }
    const handler = handlers.get(body.kind);
    if (!handler) return error("invalid", "unknown outbox kind");
    const automatic = body.automatic + (body.automatic === 0 || trigger === "scheduled" ? 1 : 0);
    const item = { ...body, attempts: body.attempts + 1, automatic };
    if (body.attempts > 0) log.warn("retry", "retrying outbox delivery", { trigger, attempt: item.attempts });
    const started = await transaction(async (tx) => {
      const current = await load(tx, id);
      if (current?.row.revision !== found.row.revision) return undefined;
      // record dispatch before the send, which can immediately trigger an authenticated outcome.
      const dispatched = { ...body, attempts: item.attempts };
      await put(tx, dispatched, current.row);
      return { body: dispatched, row: { ...current.row, revision: current.row.revision + 1 } };
    }, Boolean);
    if (!started) return error("invalid", "outbox item changed before the attempt");
    publish(ok(started.body).value);
    if (body.attempts > 0) options.attempted(ok(item).value);
    const sent = await send(handler, ok(item).value);
    if (sent.status !== "accepted") log.warn("delivery", "outbox delivery not accepted", { status: sent.status });
    if (!running) return ok(started.body);
    const expired = clock.now() >= body.expiresAt;
    const exhausted = body.status === "failed" || (handler.maxAttempts !== undefined && automatic >= body.maxAttempts);
    const status = sent.status === "accepted" ? "delivered" : sent.status === "cancelled" ? "cancelled"
      : sent.status === "fail" || expired || exhausted ? "failed" : "waiting";
    const due = automatic !== body.automatic
      ? UnixMillisSchema.parse(Math.min(body.expiresAt,
        clock.now() + retryDelay(scheduleOf(handler), automatic - 1, clock.now() - body.firstSentAt)))
      : body.nextAttemptAt;
    return finish(started, {
      automatic, status, nextAttemptAt: status === "waiting" ? due : null,
      lastError: expired && sent.status === "retry" ? "expired" : "reason" in sent ? sent.reason.slice(0, 512) : undefined,
    }, sent.status === "fail" ? handler.cancel : undefined);
  }

  async function send(handler: Handler, item: OutboxItem): Promise<OutboxDelivery> {
    if (!running) return { status: "retry", reason: "closed" };
    if (clock.now() >= item.expiresAt) return { status: "retry", reason: "expired" };
    let stop: () => void = () => undefined;
    let expiry: Cancel | undefined;
    const interrupted = new Promise<OutboxDelivery>((resolve) => {
      stop = () => resolve({ status: "retry", reason: "closed" });
      expiry = clock.schedule(UnixMillisSchema.parse(item.expiresAt),
        () => resolve({ status: "retry", reason: "expired" }));
    });
    stopSends.set(item.id, stop);
    try {
      return await Promise.race([handler.send(item), interrupted]);
    } catch (cause) {
      return { status: "retry", reason: detail(cause) };
    } finally {
      expiry?.();
      stopSends.delete(item.id);
    }
  }

  async function finish(found: Row, patch: Partial<Stored>, cancel?: Write): Promise<OutboxResult> {
    const { body, row } = found;
    const changed = await transaction(async (tx) => {
      const current = await load(tx, body.id);
      if (!current || current.row.revision !== row.revision) return undefined;
      const next = { ...body, ...patch };
      if (next.lastError === undefined) delete next.lastError;
      await cancel?.(tx, ok(next).value);
      await put(tx, next, row);
      return next;
    }, Boolean);
    if (!changed) {
      const current = await transaction((tx) => load(tx, body.id));
      return current ? ok(current.body) : error("not_found", "no such outbox item");
    }
    const result = ok(changed);
    publish(result.value, changed.status === "failed" && body.status !== "failed");
    return result;
  }

  function run(id: string, trigger: Trigger): Promise<OutboxResult> {
    const existing = inFlight.get(id);
    if (existing) return existing;
    const result = attempt(id, trigger).catch((cause: unknown) => error("failed", detail(cause))).finally(async () => {
      inFlight.delete(id);
      await options.track(arm());
    });
    inFlight.set(id, result);
    return result;
  }

  async function sweep(trigger: Trigger, target?: PeerKey, kind?: string): Promise<void> {
    if (!running) return;
    const now = clock.now();
    const rows = await transaction(list);
    if (!running) return;
    const attempts = [];
    for (const { body } of rows) {
      if (!active(body) || (target !== undefined && body.target !== target) ||
          (kind !== undefined && body.kind !== kind)) continue;
      const due = dueAt(body) <= now;
      const handler = handlers.get(body.kind);
      if (due || (trigger === "opportunistic" && handler && (target !== undefined ||
          body.lastError !== OUTBOX_UNREACHABLE || handler.retryEarlyAfterUnreachable))) {
        attempts.push(run(body.id, due ? "scheduled" : trigger));
      }
    }
    // a stalled send must not delay the next retry for another item.
    await Promise.all([arm(), ...attempts]);
  }

  const committed = (item: OutboxItem) => {
    publish(item);
    return run(item.id, "scheduled");
  };
  async function enqueue(draft: OutboxDraft, stage?: Write): Promise<OutboxResult> {
    try {
      const result = await transaction(async (tx) => {
        const inserted = await insert(tx, draft);
        if (inserted.ok) await stage?.(tx, inserted.value);
        return inserted;
      }, (result) => result.ok);
      return result.ok ? await committed(result.value) : result;
    } catch (cause) {
      return error("failed", detail(cause));
    }
  }
  const api: Omit<PeerOutbox, "subscribe"> = {
    async list(filter = {}) {
      const target = filter.target === undefined ? undefined : parsePeerKey(filter.target);
      if (target && !target.ok) throw new Error("invalid outbox target");
      const size = filter.limit !== undefined && Number.isFinite(filter.limit)
        ? Math.max(1, Math.min(100, Math.trunc(filter.limit))) : 50;
      const items = (await transaction(list)).map(({ body }) => ok(body).value)
        .filter((item) => (filter.kind === undefined || item.kind === filter.kind) &&
          (filter.status === undefined || item.status === filter.status) &&
          (target === undefined || item.target === target.peer_key) &&
          (filter.after === undefined || compare(item.id, filter.after) > 0))
        .sort((a, b) => compare(a.id, b.id));
      return { items: items.slice(0, size), next: items.length > size ? items[size - 1].id : null };
    },
    retry: (id) => run(id, "manual"),
    async cancel(id) {
      try {
        for (;;) {
          const found = await transaction((tx) => load(tx, id));
          if (!found) return error("not_found", "no such outbox item");
          if (found.body.status === "cancelled") return ok(found.body);
          if (found.body.status === "delivered") return error("invalid", "outbox item was already delivered");
          const result = await finish(found, { status: "cancelled", nextAttemptAt: null }, handlers.get(found.body.kind)?.cancel);
          if (!result.ok) return result;
          if (result.value.status === "cancelled") {
            stopSends.get(id)?.();
            return result;
          }
        }
      } catch (cause) {
        return error("failed", detail(cause));
      } finally {
        options.track(arm());
      }
    },
    enqueue,
  };

  return {
    api, insert, committed, enqueue,
    /** every item of `kind`, finished ones too. */
    items: (kind: string) => transaction(async (tx) => (await list(tx))
      .filter(({ body }) => body.kind === kind).map(({ body }) => ok(body).value)),
    failedRows: () => transaction(async (tx) => (await list(tx))
      .filter(({ body }) => body.status === "failed")
      .map(({ row, body }) => ({ item: ok(body).value, at: row.updatedAt }))),
    async delivered(id: string, kind: string, target: PeerKey): Promise<void> {
      for (;;) {
        const found = await transaction((tx) => load(tx, id));
        if (!found || !active(found.body) || found.body.kind !== kind || found.body.target !== target) return;
        const result = await finish(found, { status: "delivered", nextAttemptAt: null, lastError: undefined });
        if (!result.ok || active(result.value)) continue;
        stopSends.get(id)?.();
        await arm();
        return;
      }
    },
    async counts(): Promise<OutboxCounts> {
      const rows = await transaction(list);
      return { pending: rows.filter(({ body }) => active(body)).length,
        failed: rows.filter(({ body }) => body.status === "failed").length };
    },
    register(name: string, handler: Handler) {
      if (!name || handlers.has(name)) throw new Error(`invalid or duplicate outbox kind: ${name}`);
      if (![handler.expiresAfter ?? 1, handler.maxAttempts ?? 1].every((value) => Number.isSafeInteger(value) && value > 0) ||
        (handler.schedule !== undefined && !validRetrySchedule(handler.schedule))) throw new Error("invalid outbox policy");
      handlers.set(name, handler);
      if (running) options.track(sweep("opportunistic", undefined, name));
    },
    start() { running = true; return sweep("opportunistic"); },
    reachable: (target?: PeerKey, kind?: string) => sweep("opportunistic", target, kind),
    close() {
      running = false;
      cancelTimer?.();
      for (const stop of stopSends.values()) stop();
    },
  };
}
