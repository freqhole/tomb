// the peer core's settings kept on this device: its reachability always, and who may see it online
// and the request answer when device sync is off. they live in an opaque social record, so they
// survive a restart and need no schema of their own.

import { DEFAULT_RECORD_LIMITS } from "../../../record/extra.js";
import { validateStatus, type ProfileStatus } from "../../../social/profile/profile.js";
import type { PresenceAudience } from "../../../social/profile/presence.js";
import type { Reachability } from "../../../social/profile/reachability.js";
import { RecordIdSchema } from "../../../social/core/primitives.js";
import { settingsFields } from "../../../sync/records.js";
import { encodeHlc, parseHlc, tick } from "../../../sync/hlc.js";
import type { SocialTransaction } from "../../../social/core/contracts.js";
import type { CoreContext } from "../context.js";
import type { KnocksAnswer, RelayConnections, RequestsAnswer } from "../settings/rules.js";

export interface AppStatusRecord {
  readonly status: ProfileStatus | null;
  readonly hlc: string;
}

/** what the local record holds; the names are the stored ones, kept from earlier releases. */
export interface LocalSettings {
  readonly audience?: PresenceAudience;
  readonly reachability?: Reachability;
  readonly requests?: RequestsAnswer;
  readonly knocks?: KnocksAnswer;
  readonly relays?: Array<RelayConnections["relays"][number]>;
  readonly app_activity?: Readonly<Record<string, boolean>>;
  readonly app_statuses?: Readonly<Record<string, AppStatusRecord>>;
}

const SETTING_KIND = "peer_core_setting";
const POLICY_ID = RecordIdSchema.parse("presence_audience");

function settingsValue(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : { audience: "nobody" };
}

export async function loadSettings(ctx: CoreContext, transaction?: SocialTransaction): Promise<Record<string, unknown>> {
  const tx = transaction ?? await ctx.store.begin();
  try {
    const record = await tx.loadOpaque(SETTING_KIND, POLICY_ID, DEFAULT_RECORD_LIMITS);
    return record === null || record.deletedAt !== null ? {} : settingsValue(record.value);
  } finally {
    if (!transaction) await tx.rollback();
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
      value: JSON.parse(JSON.stringify({
        ...(existing?.deletedAt === null ? settingsValue(existing.value) : {}), ...change,
      })),
    }, DEFAULT_RECORD_LIMITS);
    await tx.commit();
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
}

export async function setAppActivity(ctx: CoreContext, app: string, enabled: boolean): Promise<void> {
  const saved = await loadSettings(ctx);
  const appActivity = appAnswers(saved.app_activity);
  appActivity[app] = enabled;
  await saveSettings(ctx, {
    app_activity: appActivity,
    ...(!enabled ? { app_statuses: appStatuses(saved.app_statuses, ctx, null, app) } : {}),
  });
}

export async function getAppActivity(ctx: CoreContext, app: string): Promise<boolean> {
  return appAnswers((await loadSettings(ctx)).app_activity)[app] ?? false;
}

export async function setAppStatus(
  ctx: CoreContext, app: string, status: ProfileStatus | null,
): Promise<void> {
  const saved = await loadSettings(ctx);
  await saveSettings(ctx, { app_statuses: appStatuses(saved.app_statuses, ctx, status, app) });
}

export async function clearAppStatus(ctx: CoreContext, app: string): Promise<void> {
  const saved = await loadSettings(ctx);
  const statuses = readAppStatuses(saved.app_statuses);
  if (!Object.hasOwn(statuses, app) || statuses[app]?.status === null) return;
  await saveSettings(ctx, { app_statuses: appStatuses(statuses, ctx, null, app) });
}

export function appAnswers(value: unknown): Record<string, boolean> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"))
    : {};
}

export function appStatuses(
  value: unknown, ctx: CoreContext, status: ProfileStatus | null, app: string,
): Record<string, AppStatusRecord> {
  const statuses = readAppStatuses(value);
  const latest = Object.values(statuses).map(({ hlc }) => parseHlc(hlc)!).sort((a, b) =>
    encodeHlc(a).localeCompare(encodeHlc(b))).at(-1);
  const origin = ctx.options.transport.self;
  const local = latest ? [latest[0], latest[1], origin] as const : [0, 0, origin] as const;
  const hlc = encodeHlc(tick(local, ctx.clock.now()));
  statuses[app] = { status, hlc };
  return statuses;
}

export function readAppStatuses(value: unknown): Record<string, AppStatusRecord> {
  const entries = typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.entries(value) : [];
  const statuses: Record<string, AppStatusRecord> = {};
  for (const [id, raw] of entries) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const record = raw as Partial<AppStatusRecord>;
    if (typeof record.hlc !== "string" || !parseHlc(record.hlc)) continue;
    if (record.status === null) {
      statuses[id] = { status: null, hlc: record.hlc };
      continue;
    }
    const valid = validateStatus(record.status);
    if (valid.ok) statuses[id] = { status: valid.value, hlc: record.hlc };
  }
  return statuses;
}
