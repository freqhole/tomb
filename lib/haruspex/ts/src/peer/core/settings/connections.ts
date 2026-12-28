import { z } from "zod";
import { peerKeyText } from "../../../devices/schema.js";
import { parsePeerKey } from "../../../identity/index.js";
import type { PeerResult } from "../../api.js";
import type { CoreContext } from "../context.js";
import { saveSettings } from "../presence/settings.js";
import type { RelayConnections, RelayUse } from "./rules.js";

const relayUse = z.enum(["use", "off"]);
const relayList = z.array(z.strictObject({ key: peerKeyText, policy: relayUse }));

export type RelayChange =
  | { kind: "addRelay" | "removeRelay"; key: string }
  | { kind: "setRelayPolicy"; key: string; policy: RelayUse }
  | { kind: "setRelayHolding"; holdFor: RelayConnections["holding"]["holdFor"] };

export function loadRelayList(ctx: CoreContext, stored: unknown): void {
  const parsed = relayList.safeParse(stored);
  ctx.configuredRelays = parsed.success ? parsed.data
    : [...new Set(ctx.options.relay?.relays)].map(key => ({ key, policy: "use" }));
}

export async function changeRelay(ctx: CoreContext, change: RelayChange): Promise<PeerResult> {
  if (!ctx.options.relay) return { ok: false, reason: "not_available", detail: "relay support is not configured" };
  if (change.kind === "setRelayHolding") {
    if (change.holdFor !== "friends" && change.holdFor !== "nobody") {
      return { ok: false, reason: "refused", detail: "invalid relay holding policy" };
    }
    if (change.holdFor !== ctx.relayPolicy.holdFor) await ctx.writeRelayPolicy({ ...ctx.relayPolicy, holdFor: change.holdFor });
    return { ok: true };
  }
  const parsed = parsePeerKey(change.key);
  if (!parsed.ok || parsed.peer_key === ctx.key || parsed.peer_key === ctx.options.transport.self) {
    return { ok: false, reason: "refused", detail: "invalid relay key" };
  }
  const key = parsed.peer_key;
  const current = ctx.configuredRelays.find(relay => relay.key === key);
  let relays: Array<RelayConnections["relays"][number]>;
  if (change.kind === "setRelayPolicy") {
    if (!current || !relayUse.safeParse(change.policy).success) {
      return { ok: false, reason: "refused", detail: "unknown relay or invalid policy" };
    }
    if (current.policy === change.policy) return { ok: true };
    relays = ctx.configuredRelays.map(relay => relay.key === key ? { key, policy: change.policy } : relay);
  } else if (change.kind === "addRelay") {
    if (current) return { ok: true };
    relays = [...ctx.configuredRelays, { key, policy: "use" }];
  } else {
    if (!current) return { ok: true };
    relays = ctx.configuredRelays.filter(relay => relay.key !== key);
  }
  await saveSettings(ctx, { relays });
  ctx.configuredRelays = relays;
  ctx.options.onChange?.();
  return { ok: true };
}
