export type Scope =
  | { readonly kind: "dataset"; readonly name: string }
  | { readonly kind: "ext_namespace"; readonly namespace: string }
  /**
   * a named app action such as `wall:paint`, declared by the host's trusted
   * app composition. never granted by family or extension-owner defaults.
   */
  | { readonly kind: "action"; readonly name: string };

export type Verb = "read" | "write";

export interface Caller {
  readonly app: string;
}

export interface AppGrantBody {
  readonly app: string;
  readonly scopes: readonly ScopedVerb[];
  readonly granted_at: number;
  readonly expires_at: number | null;
}

export interface ScopedVerb {
  readonly scope: Scope;
  readonly verb: Verb;
}

export type AuthorizationDecision = "allow" | "deny" | "needs_prompt";

export type UnlistedAppPolicy = "prompt" | "deny";

export interface AuthorizationPolicy {
  readonly family_apps?: readonly string[];
  readonly unlisted?: UnlistedAppPolicy;
}
