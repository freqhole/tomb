// responder-side operations: accepting or denying an inbound knock.
//
// the accept side effect (creating a user, granting a role, whatever
// accepting a knock actually means for the app) is always the injected
// `KnockPolicy` callback - this module only records the decision and
// resolves the knock record's status, never performs an app-specific
// effect itself.

import type {
  KnockDecision,
  KnockPolicy,
  KnockRecord,
  KnockStore,
} from "./types.js";

/**
 * accept an inbound knock: runs the injected policy and records its result
 * as an accepted decision. `decidedBy` is the responder's own node id,
 * recorded on the decision's audit entry.
 */
export async function acceptKnock(
  store: KnockStore,
  knockId: string,
  policy: KnockPolicy,
  decidedBy: string,
  at = Date.now(),
): Promise<KnockRecord> {
  const claim: KnockDecision = {
    byNodeId: decidedBy,
    outcome: "accepted",
    at,
  };
  const record = await store.getKnock(knockId);
  if (!record) {
    throw new Error(`knock ${knockId} not found`);
  }
  const claimId = await store.claimDecision(knockId, claim);
  if (claimId === null) {
    throw new Error(`knock ${knockId} already has a decision or claim`);
  }
  if (!(await store.markMayHaveStarted(knockId, claimId))) {
    throw new Error(`knock ${knockId} claim could not be marked may_have_started`);
  }
  let result: Awaited<ReturnType<KnockPolicy>>;
  try {
    result = await policy(record);
  } catch (cause) {
    throw new Error(
      `knock ${knockId} effect may have occurred; decision remains held`,
      { cause },
    );
  }
  try {
    return await store.completeDecision(knockId, claimId, result);
  } catch (cause) {
    throw new Error(
      `knock ${knockId} finalization is uncertain; effect may have occurred and decision remains held`,
      { cause },
    );
  }
}

/**
 * deny an inbound knock. no policy callback - denial has no side effect to
 * inject.
 */
export async function denyKnock(
  store: KnockStore,
  knockId: string,
  decidedBy: string,
  at = Date.now(),
): Promise<KnockRecord> {
  const claim: KnockDecision = {
    byNodeId: decidedBy,
    outcome: "denied",
    at,
  };
  return store.denyDecision(knockId, claim);
}

/**
 * ignore an inbound knock locally. the record stays pending for future
 * status checks, but disappears from the local pending list and gains no
 * decision; unlike denial, this sends no outcome to the requester.
 */
export async function ignoreKnock(
  store: KnockStore,
  knockId: string,
): Promise<KnockRecord> {
  return store.ignoreKnock(knockId);
}
