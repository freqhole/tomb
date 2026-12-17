// the knock admin commands (`knocks_*`) bound to the headless knock inbox.

import { z } from "zod";
import type { KnockAcceptDecision, KnockInboxDeps, KnockRowError } from "../solid/knock-inbox.js";
import { adminErrorDetails, adminErrorMessage, type AdminDispatch } from "./dispatch.js";

/** a knock as the admin api lists it. */
export const knockRowSchema = z.object({
  id: z.string(),
  node_id: z.string(),
  username: z.string(),
  message: z.string(),
  status: z.string(),
  created_at: z.number(),
  processed_at: z.number().nullish(),
  processed_by: z.string().nullish(),
  from_deleted_peer: z.boolean().nullish(),
  deleted_user_username: z.string().nullish(),
});
export type KnockRow = z.infer<typeof knockRowSchema>;

const rejectedSchema = z.object({ rejected: z.number() });

/** the row errors a failed knock action reports: the command's structured
 *  errors when it sent any, otherwise the thrown message. */
export function knockRowErrors(action: string, error: unknown): KnockRowError[] {
  const details = adminErrorDetails(error);
  if (details.length === 0) return [{ action, detail: adminErrorMessage(error) }];
  return details.map((detail) => ({
    action,
    title: detail.title,
    detail: detail.detail,
    errorType: detail.error_type,
  }));
}

export interface AdminKnockHooks {
  /** fired after any successful mutation. */
  onChanged?(): void;
  /** fired on a successful action; `result` is the bulk reject's count. */
  onActionSuccess?(action: string, knock: KnockRow | null, result?: unknown): void;
  /** fired on a failed action, the list included (`knock` is null then). */
  onActionError?(action: string, knock: KnockRow | null, error: unknown): void;
}

/** the knock inbox's operations over the admin commands. */
export function adminKnockInboxDeps(
  dispatch: AdminDispatch,
  hooks: AdminKnockHooks = {},
): KnockInboxDeps<KnockRow> {
  return {
    async listKnocks(includeAll: boolean) {
      const command = includeAll ? "knocks_list_all" : "knocks_list";
      return z.array(knockRowSchema).parse((await dispatch.dispatchOrThrow(command)) ?? []);
    },
    async acceptKnock(knock: KnockRow, decision: KnockAcceptDecision) {
      await dispatch.dispatchOrThrow("knocks_accept", {
        knock_id: knock.id,
        role: decision.role,
        username: decision.username ?? null,
        user_id: decision.userId ?? null,
      });
    },
    async rejectKnock(knock: KnockRow) {
      await dispatch.dispatchOrThrow("knocks_reject", { knock_id: knock.id });
    },
    async deleteKnock(knock: KnockRow) {
      await dispatch.dispatchOrThrow("knocks_delete", { knock_id: knock.id });
    },
    async rejectAllKnocks() {
      const result = await dispatch.dispatchOrThrow("knocks_reject_all");
      return rejectedSchema.catch({ rejected: 0 }).parse(result);
    },
    getId: (knock) => knock.id,
    mapError: knockRowErrors,
    ...hooks,
  };
}
