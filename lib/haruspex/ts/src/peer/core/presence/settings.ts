// the peer core's settings kept on this device: its reachability always, and who may see it online
// and the request answer when device sync is off. they live in an opaque social record, so they
// survive a restart and need no schema of their own.

import { DEFAULT_RECORD_LIMITS } from "../../../record/extra.js";
import type { PresenceAudience } from "../../../social/profile/presence.js";
import type { Reachability } from "../../../social/profile/reachability.js";
import { RecordIdSchema } from "../../../social/core/primitives.js";
import { settingsFields } from "../../../sync/records.js";
import type { CoreContext } from "../context.js";
import type { KnocksAnswer, RelayConnections, RequestsAnswer } from "../settings/rules.js";

/** what the local record holds; the names are the stored ones, kept from earlier releases. */
export interface LocalSettings {
  readonly audience?: PresenceAudience;
  readonly reachability?: Reachability;
  readonly requests?: RequestsAnswer;
  readonly knocks?: KnocksAnswer;
  readonly relays?: Array<RelayConnections["relays"][number]>;
}

const SETTING_KIND = "peer_core_setting";
const POLICY_ID = RecordIdSchema.parse("presence_audience");

function settingsValue(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : { audience: "nobody" };
}

export async function loadSettings(ctx: CoreContext): Promise<Record<string, unknown>> {
  const tx = await ctx.store.begin();
  try {
    const record = await tx.loadOpaque(SETTING_KIND, POLICY_ID, DEFAULT_RECORD_LIMITS);
    return record === null || record.deletedAt !== null ? {} : settingsValue(record.value);
  } finally {
    await tx.rollback();
  }
}

/** the request answer a saved record holds; one that does not parse counts as unanswered. */
export function storedRequests(saved: Record<string, unknown>): RequestsAnswer | undefined {
  const requests = settingsFields.shape.requests.safeParse(saved.requests);
  return requests.success ? requests.data : undefined;
}

export async function saveSettings(
  ctx: Pick<CoreContext, "store" | "clock">, change: LocalSettings,
): Promise<void> {
  const tx = await ctx.store.begin();
  try {
    const existing = await tx.loadOpaque(SETTING_KIND, POLICY_ID, DEFAULT_RECORD_LIMITS);
    await tx.compareExchangeOpaque(SETTING_KIND, POLICY_ID, existing?.revision ?? null, {
      recordKind: SETTING_KIND,
      id: POLICY_ID,
      revision: (existing?.revision ?? -1) + 1,
      updatedAt: ctx.clock.now(),
      deletedAt: null,
      version: 1,
      value: { ...(existing?.deletedAt === null ? settingsValue(existing.value) : {}), ...change },
    }, DEFAULT_RECORD_LIMITS);
    await tx.commit();
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
}
