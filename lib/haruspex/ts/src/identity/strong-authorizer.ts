import type {
  KnockCaller,
  StrongAssertion,
  StrongAuthorizer,
} from "../knock/types.js";

/** a strong-authorizer port that never grants authorization. */
export class UnavailableStrongAuthorizer implements StrongAuthorizer {
  requireStrong(
    _caller: KnockCaller,
    _operation: string,
    assertion?: StrongAssertion,
  ): ReturnType<StrongAuthorizer["requireStrong"]> {
    if (!assertion) {
      return Promise.resolve({ ok: false, error: { kind: "missing-proof" } });
    }
    if (!assertion.proof) {
      return Promise.resolve({ ok: false, error: { kind: "invalid-proof" } });
    }
    return Promise.resolve({ ok: false, error: { kind: "unavailable" } });
  }
}
