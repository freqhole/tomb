// startup task: re-check every pending remote stuck in `knock_pending` to
// see if the admin approved it while spume was closed, and finish the
// add-remote flow (createRemote + delete pending) automatically.
//
// mirrors the manual `handleRetryKnock` flow in AddRemoteModal.tsx, but
// runs unattended on app boot.
import { checkPendingApprovals } from "@freqhole/haruspex/knock";
import { toast } from "../../../components/feedback/Toast";
import { getClientForRemote, isCharnelAvailable } from "../../api/client";
import {
  deletePendingRemote,
  getAllPendingRemotes,
  updatePendingRemote,
} from "../storage/db";
import { createRemote } from "./remoteManager";

export async function checkPendingKnockApprovals(): Promise<void> {
  try {
    await checkPendingApprovals({
      listPending: getAllPendingRemotes,
      knockStatus: async (peerAddr) => {
        try {
          const client = await getClientForRemote({
            peer_addr: peerAddr,
            transport_type: isCharnelAvailable() ? "app" : "wasm",
          });
          const result = await client.admin.getKnockStatusPublic();
          return result.success && result.data ? result.data.status : undefined;
        } catch (error) {
          console.debug(
            "[pendingKnockChecker] failed to check pending knock for",
            peerAddr.slice(0, 16) + "...",
            error,
          );
          return undefined;
        }
      },
      promote: async (peerAddr) => {
        try {
          return await createRemote({ peer_addr: peerAddr });
        } catch (error) {
          console.warn("[pendingKnockChecker] createRemote failed for approved knock:", error);
          throw error;
        }
      },
      deletePending: async (id) => {
        await deletePendingRemote(id);
      },
      markStage: async (id, stage) => {
        await updatePendingRemote(id, { stage });
      },
      notify: (message) => {
        console.log("[pendingKnockChecker]", message);
        toast.success(message);
      },
    });
  } catch (err) {
    console.debug("[pendingKnockChecker] failed:", err);
  }
}
