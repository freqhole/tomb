import type { PeerKey } from "../../../identity/index.js";
import type { MessageClass } from "../../../social/profile/reachability.js";
import type { Clock } from "../../ports.js";

export interface InboundBudgetOptions {
  readonly perSender?: number;
  readonly global?: number;
  readonly sampleSize?: number;
}

/** what a dropped frame is counted as: its message class, a link hello no open offer took, an over-cap frame, or an app data drop. */
export type DroppedClass = MessageClass | "unclassified" | "link_request" | "frame_oversize" |
  "app_data" | "app_data_oversize" | "app_data_unregistered" | "app_data_rate";

export function createInboundBudget(clock: Clock, options: InboundBudgetOptions = {}) {
  const { perSender = 20, global = 200, sampleSize = 0 } = options;
  if (![perSender, global, sampleSize].every((value) => Number.isSafeInteger(value) && value >= 0)) {
    throw new RangeError("inbound budget limits must be nonnegative safe integers");
  }
  const cap = Math.min(100, sampleSize);
  const senders = new Map<PeerKey, number>();
  const counts: Partial<Record<DroppedClass, number>> = {};
  const samples: { peer: PeerKey; message: DroppedClass }[] = [];
  let total = 0;
  let resetsAt = 0;
  return {
    allow(peer: PeerKey) {
      const now = clock.now();
      if (now >= resetsAt) {
        senders.clear();
        total = 0;
        resetsAt = now + 60_000;
      }
      const used = senders.get(peer) ?? 0;
      if (total >= global || used >= perSender) return false;
      senders.set(peer, used + 1);
      total++;
      return true;
    },
    drop(peer: PeerKey, message: DroppedClass) {
      counts[message] = (counts[message] ?? 0) + 1;
      if (cap > samples.length) samples.push({ peer, message });
    },
    summary() {
      if (Object.keys(counts).length === 0) return [];
      return [{
        code: "reachability_dropped",
        detail: JSON.stringify({ counts, ...(samples.length > 0 && { samples }) }),
      }];
    },
  };
}
