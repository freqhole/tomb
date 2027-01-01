// a relay hub helps deliver while people are offline: it dials the target of a held first
// friend request or answer whose author has a live role here and whose handing device is still one
// of the author's active devices, on the peer's retry schedule, until the hold expires or
// the target takes it. the twin of rust `relay/deliver.rs`.

import { base64url } from "../../../identity/foundation/base64url.js";
import type { PeerKey } from "../../../identity/index.js";
import { MAX_RELAY_BATCH } from "../../../relay/messages.js";
import type { RelayItem, RelayStore } from "../../../relay/ports.js";
import { DEFAULT_RETRY_SCHEDULE } from "../../outbox.js";
import type { CoreContext } from "../context.js";
import { retryAttempts } from "../outbox.js";
import { bestRole } from "./hold.js";
import { FRIEND_OUTCOME_KIND, FRIEND_REQUEST_KIND } from "./payload.js";
import { openSession } from "./session.js";

/** delivery dials one pass runs at a time: background work, never a burst. */
const DIALS = 2;
const KINDS = [FRIEND_REQUEST_KIND, FRIEND_OUTCOME_KIND];
/** the held friend statements one pass looks at, oldest first. */
const SCAN = 4096;

/**
 * a hub's delivery retries. `retry` starts a background pass unless one is running; a pass covers
 * the schedule slots since the previous pass began, so a skipped tick is caught up by the next one.
 */
export function createHubDelivery(
  ctx: CoreContext, store: RelayStore, hostsApps: () => Promise<boolean>,
  provesTarget: (identity: PeerKey, device: PeerKey) => Promise<boolean>, watchMs: number,
): { retry(): Promise<void> } {
  let running = false;
  let last: number | undefined;

  async function pass(since: number, now: number): Promise<void> {
    const config = ctx.options.relay;
    if (config === undefined) return;
    await store.expire(ctx.clock.now());
    const schedule = ctx.options.retry ?? DEFAULT_RETRY_SCHEDULE;
    const roles = new Map<PeerKey, boolean>();
    const allowed = new Map<string, boolean>();
    const targets = new Map<PeerKey, { due: boolean; items: RelayItem[] }>();
    for (const item of await store.ofKinds(KINDS, SCAN)) {
      if (item.target.startsWith("locator:") || item.target === ctx.key) continue;
      // the author needs a live role here, and the handing device must still be one of the
      // author's active devices by the same device history check a pull makes: a device
      // removed since the hand-over, or one this hub cannot place, gets no push.
      const pair = `${item.from} ${item.handedBy}`;
      let ok = allowed.get(pair);
      if (ok === undefined) {
        let role = roles.get(item.from);
        if (role === undefined) {
          role = await bestRole(ctx, config, item.from) !== undefined;
          roles.set(item.from, role);
        }
        // the hub's own siblings hand over as its identity, which needs no device check.
        ok = role && (item.from === ctx.key && item.handedBy === item.from
          || await provesTarget(item.from, item.handedBy));
        allowed.set(pair, ok);
      }
      if (!ok) continue;
      // slot 0 is the hand-over itself; a slot in (since, now] makes the target due.
      const received = item.receivedAt;
      const due = retryAttempts(schedule, now - received + 1) > retryAttempts(schedule, Math.max(since - received, 0) + 1);
      const target = item.target as PeerKey;
      const entry = targets.get(target) ?? { due: false, items: [] };
      entry.due ||= due;
      entry.items.push(item);
      targets.set(target, entry);
    }
    const due = [...targets].filter(([, { due }]) => due).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    const work = async () => {
      for (let next = due.shift(); next !== undefined; next = due.shift()) {
        try {
          await deliver(next[0], next[1].items.slice(0, MAX_RELAY_BATCH));
        } catch (error) {
          ctx.emergent("relay_delivery_failed", error instanceof Error ? error.message : String(error), next[0]);
        }
      }
    };
    await Promise.all(Array.from({ length: DIALS }, work));
  }

  /** one delivery exchange with the hub as dialler: hello, one items batch, `taken`. */
  async function deliver(target: PeerKey, items: readonly RelayItem[]): Promise<void> {
    const session = await openSession(ctx, target, { deliver: true, refreshApps: false })
      .catch(() => "unreachable" as const);
    if (typeof session === "string") return;
    try {
      await session.send({
        type: "haruspex:relay-items",
        v: 1,
        items: items.map(({ id, kind, payload, suite, slot }) => ({
          id, kind, payload: base64url(payload), ...(suite !== "none" && { suite }),
          ...(slot !== undefined && { slot }),
        })),
      });
      const reply = await session.reply();
      const taken = reply?.type === "haruspex:relay-taken"
        ? items.filter((item) => reply.ids.includes(item.id)).map((item) => item.id)
        : [];
      if (taken.length > 0) await store.remove(target, taken);
    } finally {
      session.close();
    }
  }

  return {
    async retry() {
      if (running) return;
      running = true;
      try {
        if (!await hostsApps()) return;
        const now = ctx.clock.now();
        const since = last ?? now - watchMs;
        last = now;
        await pass(since, now);
      } catch (error) {
        ctx.emergent("relay_delivery_failed", error instanceof Error ? error.message : String(error));
      } finally {
        running = false;
      }
    },
  };
}
