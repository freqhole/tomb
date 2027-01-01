// boot-time sweep that promotes any outbound knock that has been accepted
// (or denied) while the app was closed.

import { checkKnockStatus } from "./requester.js";
import type { KnockRecord, KnockStore, KnockTransport } from "./types.js";

export interface PendingApproval {
  id: string;
  peer_addr: string;
  stage: string;
}

export interface PendingApprovalCheckerDeps {
  listPending(): Promise<PendingApproval[]>;
  knockStatus(peerAddr: string): Promise<"pending" | "accepted" | "rejected" | undefined>;
  promote(peerAddr: string): Promise<{ name: string }>;
  deletePending(id: string): Promise<void>;
  markStage(id: string, stage: "knock_accepted" | "knock_rejected"): Promise<void>;
  notify(message: string): void | Promise<void>;
}

export interface PendingKnockCheckerDeps {
  store: KnockStore;
  transport: KnockTransport;
  /**
   * fired once per outbound knock that has just resolved to accepted - a
   * toast/notification hook is the typical use. this sweep never acts on
   * the result itself beyond persisting the decision.
   */
  onAccepted: (record: KnockRecord) => void | Promise<void>;
  onDenied?: (record: KnockRecord) => void | Promise<void>;
}

/**
 * re-checks every pending outbound knock and fires the injected callback
 * for any that has resolved since the app was last open. peers that are
 * unreachable are left pending, retried on the next sweep.
 */
export async function checkPendingKnocks(deps: PendingKnockCheckerDeps): Promise<void> {
  const pending = await deps.store.listPending();
  const outbound = pending.filter((record) => record.direction === "outbound");

  await Promise.all(
    outbound.map(async (record) => {
      let updated: KnockRecord;
      try {
        updated = await checkKnockStatus(deps.store, deps.transport, record.id);
      } catch {
        return;
      }
      if (updated.status === "accepted") {
        await deps.onAccepted(updated);
      } else if (updated.status === "denied") {
        await deps.onDenied?.(updated);
      }
    }),
  );
}

export async function checkPendingApprovals(
  deps: PendingApprovalCheckerDeps,
): Promise<void> {
  const pending = await deps.listPending();
  const approvals = pending.filter((entry) => entry.stage === "knock_pending");

  await Promise.all(
    approvals.map(async (entry) => {
      let status: "pending" | "accepted" | "rejected" | undefined;
      try {
        status = await deps.knockStatus(entry.peer_addr);
      } catch {
        return;
      }

      if (status === "accepted") {
        let remote: { name: string };
        try {
          remote = await deps.promote(entry.peer_addr);
          await deps.deletePending(entry.id);
        } catch {
          await deps.markStage(entry.id, "knock_accepted");
          return;
        }
        await deps.notify(`access granted - ${remote.name} added`);
      } else if (status === "rejected") {
        await deps.markStage(entry.id, "knock_rejected");
      }
    }),
  );
}
