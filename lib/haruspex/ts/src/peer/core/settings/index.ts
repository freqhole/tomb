// reads and changes the privacy settings. presence and the request answer sync to the person's other
// devices when sync is on; reachability stays on this device.

import { z } from "zod";
import { REACHABILITY } from "../../../social/profile/reachability.js";
import type { SocialPolicy } from "../../../social/policy/types.js";
import { settingsFields } from "../../../sync/records.js";
import type { CoreContext } from "../context.js";
import { saveSettings } from "../presence/settings.js";
import { policyAnswer, type PeerSettings, type SettingName, type SettingsPatch } from "./rules.js";

export type SettingsResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "refused"; readonly detail: string }
  | { readonly ok: false; readonly reason: "locked"; readonly setting: SettingName; readonly detail: string };

const patchSchema = z.strictObject({
  presence: settingsFields.shape.audience.unwrap(),
  requests: settingsFields.shape.requests.unwrap(),
  knocks: settingsFields.shape.knocks.unwrap(),
  reachability: z.enum(REACHABILITY),
}).partial();

/** the settings in effect: the app's locks, then the person's answers, then what the policy holds. */
export function readSettings(ctx: CoreContext, policy: SocialPolicy): PeerSettings {
  return {
    presence: ctx.audience,
    requests: ctx.requests ?? policyAnswer(policy),
    knocks: ctx.knocks,
    reachability: ctx.reachability,
    relay_use: ctx.relayUse,
    locks: ctx.options.settings?.locks ?? {},
  };
}

/** stores a change, syncs presence and the request answer to the siblings when sync is on, and applies it now. */
export async function writeSettings(ctx: CoreContext, change: SettingsPatch): Promise<void> {
  const { presence, requests, knocks, reachability } = change;
  const shared = {
    ...(presence === undefined ? {} : { audience: presence }),
    ...(requests === undefined ? {} : { requests }),
    ...(knocks === undefined ? {} : { knocks }),
  };
  const local = ctx.sync ? {} : shared;
  if (reachability !== undefined || Object.keys(local).length) {
    await saveSettings(ctx, { ...local, ...(reachability === undefined ? {} : { reachability }) });
  }
  if (ctx.sync && Object.keys(shared).length) await ctx.writeSyncFields("peer_settings", shared);
  ctx.storeSettings(ctx.sync ? { reachability } : change);
  await ctx.projectAnswers();
  if (reachability !== undefined) await ctx.timers.reconcile();
  ctx.presence.ensureTicking();
  ctx.options.onChange?.();
}

export async function updateSettings(ctx: CoreContext, input: SettingsPatch): Promise<SettingsResult> {
  const parsed = patchSchema.safeParse(input);
  if (!parsed.success) return { ok: false, reason: "refused", detail: "settings not changed: unknown setting or answer" };
  const locks = ctx.options.settings?.locks ?? {};
  for (const [name, value] of Object.entries(parsed.data) as [SettingName, unknown][]) {
    const lock = locks[name];
    if (lock !== undefined && value !== lock.value) {
      return { ok: false, reason: "locked", setting: name, detail: `${name} is set by the app: ${lock.reason}` };
    }
  }
  await writeSettings(ctx, parsed.data);
  return { ok: true };
}
