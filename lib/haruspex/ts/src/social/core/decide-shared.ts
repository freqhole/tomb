import {
  claimIdLookupKey,
  DecisionIdsSchema,
  lockTargetFor,
  type DecisionIds,
} from "./decision.js";
import type {
  Decision,
  DeltaOperation,
  Effect,
  EffectiveSocialPolicy,
  Result,
  SocialError,
} from "./contracts.js";
import type { PeerKey } from "../../identity/index.js";
import type { JsonValue } from "../policy/validate.js";
import {
  EffectIdSchema,
  RecordIdSchema,
  UnixMillisSchema,
  type RecordId,
  type UnixMillis,
} from "./primitives.js";

export interface ClaimReference {
  readonly id: RecordId;
  readonly target: string;
}

export function invalidRecord(field: string, reason: string): Result<never, SocialError> {
  return { ok: false, error: { code: "invalid_record", field, reason } };
}

/** looks up the host-supplied stable claim id for one (event kind, peer, request) lock target. */
export function claimReference(
  ids: DecisionIds,
  eventKind: string,
  peer: PeerKey,
  requestId: string,
): Result<ClaimReference, SocialError> {
  const parsedIds = DecisionIdsSchema.safeParse({
    event_key: ids?.eventKey,
    values: ids?.values,
  });
  if (!parsedIds.success) return invalidRecord("decision_ids", "invalid decision ids");
  let target: string;
  try {
    target = lockTargetFor(peer, requestId, eventKind);
  } catch (error) {
    return invalidRecord(
      "claim.target",
      error instanceof Error ? error.message : "invalid claim target",
    );
  }
  const key = claimIdLookupKey(parsedIds.data.eventKey, eventKind, target);
  const id = RecordIdSchema.safeParse(parsedIds.data.values[key]);
  if (!id.success) return invalidRecord("decision_ids.values", `missing stable claim id: ${key}`);
  return { ok: true, value: { id: id.data, target } };
}

/** a decision with no claim: its effect is derived from stored state, so a replay changes nothing. */
export function claimlessDecision(operations: readonly DeltaOperation[] = []): Decision {
  return {
    delta: { operations, claim: null, rateWindows: [], policyTrace: [] },
    effects: [],
  };
}

export function claimedDecision(
  claim: ClaimReference,
  now: UnixMillis,
  decision: string,
  policy: EffectiveSocialPolicy,
  operations: readonly DeltaOperation[] = [],
  effects: readonly Effect[] = [],
): Decision {
  return {
    delta: {
      operations,
      claim: {
        id: claim.id,
        target: claim.target,
        decision,
        decidedAt: UnixMillisSchema.parse(now),
      },
      rateWindows: [],
      policyTrace: policy.trace,
    },
    effects,
  };
}

/**
 * ids for records and effects created by a claimed decision derive from its claim id, so a
 * replay of the same decision yields the same ids and a new decision never reuses one.
 */
export function derivedId(claim: ClaimReference, part: string): string {
  return `${claim.id}/${part}`;
}

/** a best-effort, idempotent send to a peer; the receiver dedupes by request id and claim. */
export function sendEffect(
  claim: ClaimReference,
  index: number,
  to: PeerKey,
  message: { readonly [key: string]: JsonValue },
): Effect {
  return {
    id: EffectIdSchema.parse(derivedId(claim, `effect/${index}`)),
    kind: { type: "send", to, message },
  };
}

export function nextRevision(rev: number, field: string): Result<number, SocialError> {
  if (rev >= Number.MAX_SAFE_INTEGER) {
    return invalidRecord(field, "revision exceeds the safe-integer range");
  }
  return { ok: true, value: rev + 1 };
}
