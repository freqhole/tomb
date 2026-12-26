// shared pieces of the social service: finalizing decisions that carry send effects, and the
// authorized load used by the local-command entry points.

import { DEFAULT_RECORD_LIMITS } from "../../record/extra.js";
import type { ExtRegistry } from "../../record/ext_registry.js";
import {
  SocialStoreError,
  type Decision,
  type DecisionClaimState,
  type Effect,
  type EffectReport,
  type Result,
  type SocialError,
  type SocialScope,
  type SocialServiceResult,
  type SocialSnapshot,
  type SocialStore,
  type SocialTransaction,
} from "../core/contracts.js";
import { grantsFromRecords } from "../access/grant.js";
import { effectivePolicy, type PolicyBounds } from "../policy/validate.js";
import type { EffectiveSocialPolicy } from "../core/contracts.js";
import type { RecordId, UnixMillis } from "../core/primitives.js";
import { authorize } from "../access/rules.js";
import type { Caller, Verb } from "../access/scope.js";
import type { SenderProfile } from "../request/wire.js";
import type { SocialOriginVerifier } from "../request/origin.js";
import type { PeerKey } from "../../identity/index.js";

/**
 * performs send effects outside any transaction. one report per effect, in order; a send that
 * fails is reported as failed, never thrown, and never undoes the decision it belongs to.
 */
export interface EffectExecutor {
  execute(effects: readonly Effect[]): Promise<readonly EffectReport[]>;
}

export interface SocialServiceOptions {
  readonly store: SocialStore;
  readonly caller: Caller;
  readonly policyBounds?: PolicyBounds;
  readonly registry?: ExtRegistry;
  /** defaults to checking the origin's signed statement. */
  readonly originVerifier?: SocialOriginVerifier;
  /** checks an authenticated requester inside the same transaction as request intake. */
  readonly suppressRequest?: (tx: SocialTransaction, peer: PeerKey, now: UnixMillis) => Promise<boolean>;
  /** runs send effects; without it a decision that carries effects is refused. */
  readonly effects?: EffectExecutor;
  /** the local card used in replies the engine sends on its own (auto-accept and auto-reject). */
  readonly localProfile?: SenderProfile;
}

export function failure(field: string, reason: string): Result<never, SocialError> {
  return { ok: false, error: { code: "invalid_record", field, reason } };
}

export function hasScopeKinds(scope: SocialScope, required: readonly string[]): boolean {
  const kinds = new Set(scope.recordKinds.map((kind) =>
    typeof kind === "string" ? kind : kind.unknown
  ));
  return required.every((kind) => kinds.has(kind));
}

export function storeFailure(error: unknown): SocialError {
  if (error instanceof SocialStoreError) return { code: "store", error };
  return {
    code: "invalid_record",
    field: "social service",
    reason: error instanceof Error ? error.message : "social operation failed",
  };
}

export async function rollback(transaction: SocialTransaction): Promise<void> {
  try {
    await transaction.rollback();
  } catch {
    // preserve the original failure
  }
}

function isSend(effect: Effect): boolean {
  const kind = effect.kind;
  return typeof kind === "object" && kind !== null && !Array.isArray(kind) && kind.type === "send";
}

function requireSendOnly(effects: readonly Effect[], executor: EffectExecutor | undefined): void {
  if (executor === undefined || !effects.every(isSend)) {
    throw new SocialStoreError("unavailable", "only send effects can be executed and recovered");
  }
}

async function finalizeSends(
  store: SocialStore,
  executor: EffectExecutor,
  claimId: RecordId,
  effects: readonly Effect[],
): Promise<Result<SocialServiceResult, SocialError>> {
  let reports: readonly EffectReport[];
  try {
    reports = await executor.execute(effects);
  } catch {
    reports = effects.map((effect) => ({
      type: "executed" as const,
      receipt: { effectId: effect.id, status: "failed" as const },
    }));
  }
  let tx: SocialTransaction | undefined;
  try {
    tx = await store.begin();
    const result = await tx.applyAndFinalize(claimId, reports);
    await tx.commit();
    return { ok: true, value: result };
  } catch (error) {
    if (tx) await rollback(tx);
    return { ok: false, error: storeFailure(error) };
  }
}

/**
 * settles a claim that already exists. a finalized claim returns its saved result; a pending
 * one is finished, re-sending its (idempotent) send effects first. owns `tx`.
 */
export async function settleExisting(
  store: SocialStore,
  executor: EffectExecutor | undefined,
  tx: SocialTransaction,
  claimId: RecordId,
  existing: DecisionClaimState,
): Promise<Result<SocialServiceResult, SocialError>> {
  try {
    if (existing.state === "finalized") {
      await tx.commit();
      return { ok: true, value: existing.result };
    }
    if (existing.decision.effects.length === 0) {
      const result = await tx.applyAndFinalize(claimId, []);
      await tx.commit();
      return { ok: true, value: result };
    }
    requireSendOnly(existing.decision.effects, executor);
    await tx.commit();
  } catch (error) {
    await rollback(tx);
    return { ok: false, error: storeFailure(error) };
  }
  return finalizeSends(store, executor!, claimId, existing.decision.effects);
}

/**
 * claims a new decision first (first wins), then applies it. with send effects the claim is
 * committed pending, the sends run outside the transaction, and a second transaction applies
 * the delta and finalizes with the reports. owns `tx`.
 */
export async function settleNew(
  store: SocialStore,
  executor: EffectExecutor | undefined,
  tx: SocialTransaction,
  decision: Decision,
  claimId: RecordId,
): Promise<Result<SocialServiceResult, SocialError>> {
  try {
    if (decision.effects.length === 0) {
      await tx.claimFirstWins(decision);
      const result = await tx.applyAndFinalize(claimId, []);
      await tx.commit();
      return { ok: true, value: result };
    }
    requireSendOnly(decision.effects, executor);
    await tx.claimFirstWins(decision);
    await tx.commit();
  } catch (error) {
    await rollback(tx);
    return { ok: false, error: storeFailure(error) };
  }
  return finalizeSends(store, executor!, claimId, decision.effects);
}

/**
 * applies a decision that takes no claim (a drop caused by the stored state, like a block), so
 * the same request can be decided again when that state changes. owns `tx`.
 */
export async function settleClaimless(
  tx: SocialTransaction,
  decision: Decision,
): Promise<Result<SocialServiceResult, SocialError>> {
  try {
    await tx.apply(decision.delta);
    await tx.commit();
    return { ok: true, value: { decision, effectReports: [] } };
  } catch (error) {
    await rollback(tx);
    return { ok: false, error: storeFailure(error) };
  }
}

export interface AuthorizedLoad {
  readonly tx: SocialTransaction;
  readonly snapshot: SocialSnapshot;
  readonly policy: EffectiveSocialPolicy;
}

/** opens a transaction, loads the scope and requires the verb on the friends dataset for the caller. */
export async function loadAuthorized(
  store: SocialStore,
  caller: Caller,
  bounds: PolicyBounds,
  registry: ExtRegistry,
  scope: SocialScope,
  now: UnixMillis,
  verb: Verb = "write",
): Promise<Result<AuthorizedLoad, SocialError>> {
  let tx: SocialTransaction | undefined;
  try {
    tx = await store.begin();
    const snapshot = await tx.load(scope);
    if (snapshot.localPeer !== scope.localPeer) {
      throw new SocialStoreError("unavailable", "loaded owner does not match trusted scope");
    }
    const effective = effectivePolicy(snapshot.policy, bounds);
    if (!effective.ok) {
      await rollback(tx);
      return {
        ok: false,
        error: {
          code: "invalid_record",
          field: "social_policy",
          reason: "message" in effective.error ? effective.error.message : effective.error.code,
        },
      };
    }
    const grants = grantsFromRecords(snapshot.appGrants, registry, DEFAULT_RECORD_LIMITS);
    const decision = authorize(
      effective.value.apps,
      grants,
      registry,
      caller,
      { kind: "dataset", name: "friends" },
      verb,
      now,
    );
    if (decision !== "allow") {
      throw new SocialStoreError("unavailable", `social ${verb} authorization denied`);
    }
    return { ok: true, value: { tx, snapshot, policy: effective.value } };
  } catch (error) {
    if (tx) await rollback(tx);
    return { ok: false, error: storeFailure(error) };
  }
}

/**
 * loads under authorization, lets `decide` produce a claimless decision from the snapshot, and
 * applies and commits it in the same transaction. a refused decision or a failure rolls back.
 */
export async function applyLocalDecision(
  store: SocialStore,
  caller: Caller,
  bounds: PolicyBounds,
  registry: ExtRegistry,
  scope: SocialScope,
  now: UnixMillis,
  decide: (snapshot: SocialSnapshot, policy: EffectiveSocialPolicy) => Result<Decision, SocialError>,
): Promise<Result<Decision, SocialError>> {
  const loaded = await loadAuthorized(store, caller, bounds, registry, scope, now);
  if (!loaded.ok) return loaded;
  const { tx, snapshot, policy } = loaded.value;
  try {
    const decision = decide(snapshot, policy);
    if (!decision.ok) {
      await rollback(tx);
      return decision;
    }
    await tx.apply(decision.value.delta);
    await tx.commit();
    return decision;
  } catch (error) {
    await rollback(tx);
    return { ok: false, error: storeFailure(error) };
  }
}
