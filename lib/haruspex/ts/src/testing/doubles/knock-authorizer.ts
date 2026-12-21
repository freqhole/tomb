import type {
  GrantPreview,
  GrantPreviewError,
  GroupGrantPreview,
  KnockCaller,
  StrongAssertion,
  StrongAuthorizationError,
  StrongAuthorizer,
  StrongProof,
} from "../../knock/types.js";
import { groupGrantRequiresStrong } from "../../knock/authorization.js";

export class MemoryStrongAuthorizer implements StrongAuthorizer {
  constructor(private readonly allowed: ReadonlySet<string>) {}

  async requireStrong(
    caller: KnockCaller,
    operation: string,
    assertion?: StrongAssertion,
  ): Promise<
    | { readonly ok: true; readonly value: StrongProof }
    | { readonly ok: false; readonly error: StrongAuthorizationError }
  > {
    if (!assertion) {
      return { ok: false, error: { kind: "missing-proof" } };
    }
    if (!assertion.proof || !this.allowed.has(`${caller.nodeId}:${operation}`)) {
      return { ok: false, error: { kind: "invalid-proof" } };
    }
    return {
      ok: true,
      value: { operation, proof: assertion.proof },
    };
  }
}

export class MemoryGrantPreview implements GrantPreview {
  constructor(
    private readonly admins: ReadonlySet<string>,
    private readonly previews: ReadonlyMap<string, GroupGrantPreview>,
  ) {}

  async preview(
    caller: KnockCaller,
    group: string,
  ): Promise<
    | { readonly ok: true; readonly value: GroupGrantPreview }
    | { readonly ok: false; readonly error: GrantPreviewError }
  > {
    if (!this.admins.has(caller.nodeId)) {
      return { ok: false, error: { kind: "not-group-admin" } };
    }
    const preview = this.previews.get(group);
    if (!preview) {
      return { ok: false, error: { kind: "group-not-found" } };
    }
    const validated = groupGrantRequiresStrong(group, preview);
    if (!validated.ok) return validated;
    return { ok: true, value: preview };
  }
}
