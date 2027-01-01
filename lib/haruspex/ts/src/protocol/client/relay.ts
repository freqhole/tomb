import { INBOX_FEATURE, INBOX_VERSION, type Agreed } from "../features.js";

export const INBOX_NAMESPACE = "haruspex";
export const INBOX_ITEM_KIND = "haruspex:inbox-item";

export interface RelayKindEntry {
  readonly namespace: string;
  readonly kind: string;
  readonly feature: string;
  readonly version: number;
}

export const RELAY_KINDS: readonly RelayKindEntry[] = Object.freeze([
  Object.freeze({
    namespace: INBOX_NAMESPACE,
    kind: INBOX_ITEM_KIND,
    feature: INBOX_FEATURE,
    version: INBOX_VERSION,
  }),
]);

export type RelayDispatch<T> =
  | { kind: "handled"; value: T }
  | { kind: "opaque"; payload: Uint8Array };

/**
 * preparatory routing only; no production relay transport calls this yet.
 * route only negotiated known payloads. callers enforce policy, deadline,
 * bounds and sender/target authorization; handlers validate before delivery.
 * a handler failure must propagate rather than turn into opaque forwarding.
 */
export function dispatchRelayPayload<T>(
  namespace: string | null | undefined,
  kind: string,
  payload: Uint8Array,
  agreed: Agreed,
  handler: (entry: RelayKindEntry, payload: Uint8Array) => T,
): RelayDispatch<T> {
  const entry = RELAY_KINDS.find(candidate =>
    candidate.namespace === namespace &&
    candidate.kind === kind &&
    agreed.supports(candidate.feature) === candidate.version,
  );
  return entry
    ? { kind: "handled", value: handler(entry, payload) }
    : { kind: "opaque", payload };
}
