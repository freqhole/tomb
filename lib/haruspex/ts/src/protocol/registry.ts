import { getKindEntry, isRequestType, type KindEntry } from "./messages.js";

const RESERVED_NAMESPACE = "haruspex:";
const haruspexOwned = new WeakSet<object>();

/** marks entries as haruspex's own, the only ones allowed in the reserved namespace. */
export function reserveHaruspexKinds<E extends object>(entries: readonly E[]): readonly E[] {
  for (const entry of entries) haruspexOwned.add(entry);
  return entries;
}

export function validateAdditionalKinds<M extends { type: string }>(
  additional: readonly KindEntry<M>[],
): void {
  const seen = new Set<string>();
  for (const kind of additional) {
    if (
      !kind.ty || getKindEntry(kind.ty) || seen.has(kind.ty) ||
      (kind.ty.startsWith(RESERVED_NAMESPACE) && !haruspexOwned.has(kind)) ||
      !Number.isInteger(kind.max_v) || kind.max_v < 0 || kind.max_v > 255
    ) {
      throw new Error(`invalid or duplicate kind: ${kind.ty}`);
    }
    seen.add(kind.ty);
  }
}

export function isRequestWithRegistry<M extends { type: string }>(
  type: string,
  additional: readonly KindEntry<M>[],
): boolean {
  validateAdditionalKinds(additional);
  return additional.find((kind) => kind.ty === type)?.request ?? isRequestType(type);
}
