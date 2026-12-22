import type { PeerKey } from "../identity/index.js";
import type { DeviceSet, IdentityRef } from "./ops.js";

export type SenderResolution =
  | { readonly kind: "own_sibling" | "unknown" }
  | { readonly kind: "friend" | "removed"; readonly identity: IdentityRef };

export function resolveSender(
  device: PeerKey,
  own: IdentityRef,
  ownSet: DeviceSet | undefined,
  friends: readonly DeviceSet[],
): SenderResolution {
  const status = (set: DeviceSet) => set.devices.find(({ key }) => key === device)?.status;
  if (ownSet?.identity === own && status(ownSet) === "active") return { kind: "own_sibling" };
  if (ownSet?.identity === own && status(ownSet) === "removed") return { kind: "removed", identity: own };
  const removed = friends.find((set) => status(set) === "removed");
  if (removed) return { kind: "removed", identity: removed.identity };
  const active = friends.filter((set) => status(set) === "active");
  return active.length === 1 ? { kind: "friend", identity: active[0].identity } : { kind: "unknown" };
}
