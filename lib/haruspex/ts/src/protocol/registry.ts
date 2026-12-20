import { getKindEntry, isRequestType, type KindEntry } from "./messages.js";

export function validateAdditionalKinds<M extends { type: string }>(
  additional: readonly KindEntry<M>[],
): void {
  const seen = new Set<string>();
  for (const kind of additional) {
    if (
      !kind.ty || kind.ty.includes(":") || getKindEntry(kind.ty) || seen.has(kind.ty) ||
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
