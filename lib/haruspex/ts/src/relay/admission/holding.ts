// the relay hub's count of held admission copies, the twin of rust `relay::admission::holding`:
// at most 200 live copies per app (the authority and app resource) and 4 per applicant identity
// per app, shared by both operations and every device. an exact duplicate is not counted again
// and never refreshes its expiry or changes owner. the caller checks and inserts in one
// transaction, and frees a copy's count only when that copy expires or is taken.

import type { PeerKey } from "../../identity/foundation/index.js";
import type { Result } from "../../social/core/contracts.js";
import type { AdmissionRefusal, Scope } from "./schema.js";

export const MAX_HELD_PER_APP = 200;
export const MAX_HELD_PER_APPLICANT = 4;

/** one held copy as the hub counts it. `applicant` is the putting device's resolved identity. */
export interface HeldCopy {
  readonly id: string;
  readonly scope: Scope;
  readonly applicant: PeerKey;
  readonly expiresAtMs: number;
}

/** the host's settings; each can only tighten its maximum. */
export interface HoldCaps {
  readonly perApp?: number;
  readonly perApplicant?: number;
}

const tighten = (value: number | undefined, max: number) => value !== undefined && value < max ? value : max;
const sameScope = (a: Scope, b: Scope) => a.endpoint === b.endpoint && a.app === b.app;

/** whether the hub may hold `copy` next to `held`: `new` to store it, `duplicate` to acknowledge only. */
export function admitHeld(
  held: readonly HeldCopy[], copy: HeldCopy, nowMs: number, caps: HoldCaps = {},
): Result<"new" | "duplicate", AdmissionRefusal> {
  const live = held.filter(other => other.expiresAtMs > nowMs);
  const other = live.find(({ id }) => id === copy.id);
  if (other) {
    return sameScope(other.scope, copy.scope) && other.applicant === copy.applicant
      ? { ok: true, value: "duplicate" } : { ok: false, error: "binding" };
  }
  const app = live.filter(({ scope }) => sameScope(scope, copy.scope));
  if (app.length >= tighten(caps.perApp, MAX_HELD_PER_APP) ||
      app.filter(({ applicant }) => applicant === copy.applicant).length >=
        tighten(caps.perApplicant, MAX_HELD_PER_APPLICANT)) {
    return { ok: false, error: "quota" };
  }
  return { ok: true, value: "new" };
}
