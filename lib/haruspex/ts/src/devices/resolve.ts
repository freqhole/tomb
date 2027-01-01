import type { PeerKey } from "../identity/index.js";
import type { DeviceSet, IdentityRef } from "./ops.js";

export type SenderResolution =
  | { readonly kind: "own_sibling" | "unknown" }
  | { readonly kind: "friend" | "removed" | "suspended"; readonly identity: IdentityRef };

/** a suspended device is neither a sibling nor a friend: it may only carry device ops toward a resolver. */
export function resolveSender(
  device: PeerKey,
  own: IdentityRef,
  ownSet: DeviceSet | undefined,
  friends: readonly DeviceSet[],
): SenderResolution {
  const status = (set: DeviceSet) => {
    const entry = set.devices.find(({ key }) => key === device);
    return entry && (set.retired ? "removed" : entry.status);
  };
  const mine = ownSet?.identity === own ? status(ownSet) : undefined;
  if (mine === "active") return { kind: "own_sibling" };
  if (mine) return { kind: mine, identity: own };
  for (const kind of ["removed", "suspended"] as const) {
    const set = friends.find((set) => status(set) === kind);
    if (set) return { kind, identity: set.identity };
  }
  const active = friends.filter((set) => status(set) === "active");
  return active.length === 1 ? { kind: "friend", identity: active[0].identity } : { kind: "unknown" };
}

/** removed and suspended devices deliver nothing but, for a suspended own sibling, device ops. */
export const isBarred = (resolved?: SenderResolution): boolean =>
  resolved?.kind === "removed" || resolved?.kind === "suspended";
