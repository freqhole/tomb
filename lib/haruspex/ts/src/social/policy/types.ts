import type { AcceptAction, AcceptRule } from "../request/accept.js";
import type { ProfileField, ProfilePolicy, ProfileRuleLimits } from "../profile/profile.js";
import type { AuthorizationPolicy } from "../access/scope.js";

export type RequestMode = "everyone" | "nobody";
export type ShareAudience = "friends" | "groups" | "everyone" | "nobody";
export type RelayKindRule = "pass_through" | "drop";
export type RelayScope = "friends" | { readonly groups: readonly string[] };
export const knownConditions = [
  "is_friend", "has_outbound_request", "friend_status_is", "vouched_by",
  "known_identity", "has_access_elsewhere", "relayed_by", "valid_invite_code",
] as const;
export type KnownCondition = typeof knownConditions[number];
export type AcceptConditionKind = KnownCondition | { readonly kind: "unknown"; readonly raw: string };
export type GroupIdBounds =
  | { readonly mode: "any" }
  | { readonly mode: "only"; readonly ids: readonly string[] };

export interface RelayKindOverride {
  readonly namespace: string | null;
  readonly kind: string;
  readonly rule: RelayKindRule;
}

export interface RelayNamespaceRule {
  readonly defaultRule: RelayKindRule;
  readonly overrides: Readonly<Record<string, RelayKindRule>>;
}

export interface NamespaceBounds {
  readonly defaultRule: RelayKindRule;
  readonly overrides: Readonly<Record<string, RelayKindRule>>;
}

export interface KindBounds {
  readonly defaultRule: RelayKindRule;
  readonly overrides: readonly RelayKindOverride[];
}

export interface AcceptSettings {
  readonly rules: readonly AcceptRule[];
  readonly digestsFrom: "friends";
  readonly relayedRequests: "same_as_direct" | "drop";
  readonly gossipInvites: "same_as_direct" | "drop";
  readonly sharesFrom: ShareAudience;
}

export interface RelaySettings {
  readonly scope: RelayScope;
  readonly carries: readonly ProfileField[];
  readonly ttlDays: number;
  readonly outcomeRetentionDays: number;
  readonly kinds: readonly RelayKindOverride[];
  readonly namespaces: RelayNamespaceRule;
  readonly maxItemBytes: number;
  readonly maxBatchBytes: number;
}

export interface AbuseLimits {
  readonly maxPendingPerPeer: 1;
  readonly requestsPerPeerPerHour: number;
}

export interface BlockedHandling {
  readonly mode: "drop_and_withdraw";
}

export interface TombstonePolicy {
  readonly retainDays: number | null;
}

export interface KnockSettings {
  readonly acceptFrom: "anyone" | "friends";
  readonly retryAfterHours: number;
  readonly expireAfterHours: null;
}

export interface RelayScopeBounds {
  readonly friends: boolean;
  readonly groups: GroupIdBounds;
}

export interface PolicyBounds {
  readonly allowedRequestModes: readonly RequestMode[];
  readonly allowedRelayedRequests: readonly ("same_as_direct" | "drop")[];
  readonly allowedGossipInvites: readonly ("same_as_direct" | "drop")[];
  readonly allowedShareAudiences: readonly ShareAudience[];
  readonly acceptMinimumAction: AcceptAction;
  readonly allowedAcceptConditions: readonly AcceptConditionKind[];
  readonly allowedProfileFields: readonly ProfileField[];
  readonly profileRules: ProfileRuleLimits;
  readonly relayScope: RelayScopeBounds;
  readonly allowedNamespaces: NamespaceBounds;
  readonly allowedKinds: KindBounds;
  readonly maxItemBytes: number;
  readonly maxBatchBytes: number;
  readonly maxTtlDays: number;
  readonly maxOutcomeRetentionDays: number;
  readonly maxRequestsPerPeerPerHour: number;
  readonly minTombstoneRetainDays: number | null;
  readonly allowedKnockAcceptFrom: readonly ("anyone" | "friends")[];
  readonly maxKnockRetryAfterHours: number;
}

export interface SocialPolicy {
  readonly id: string;
  readonly rev: number;
  readonly updated_at: number;
  readonly deleted_at: number | null;
  readonly v: number;
  readonly ext: Readonly<Record<string, unknown>>;
  readonly extra: Readonly<Record<string, unknown>>;
  readonly requestMode: RequestMode;
  readonly accept: AcceptSettings;
  readonly profile: ProfilePolicy;
  readonly profileRules: ProfileRuleLimits;
  readonly relay: RelaySettings;
  readonly limits: AbuseLimits;
  readonly blocked: BlockedHandling;
  readonly tombstones: TombstonePolicy;
  readonly knock: KnockSettings;
  readonly apps: Required<AuthorizationPolicy>;
  readonly appBounds: PolicyBounds;
}

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface PolicyTraceEntry {
  readonly field: string;
  readonly userRuleIndex: number | null;
  readonly appBound: string;
  readonly effectiveValue: JsonValue;
}

export type PolicyTrace = PolicyTraceEntry[];

export interface EffectiveSocialPolicy {
  readonly requestMode: RequestMode;
  readonly accept: AcceptSettings;
  readonly profile: ProfilePolicy;
  readonly profileRules: ProfileRuleLimits;
  readonly relay: RelaySettings;
  readonly limits: AbuseLimits;
  readonly blocked: BlockedHandling;
  readonly tombstones: TombstonePolicy;
  readonly knock: KnockSettings;
  readonly apps: Required<AuthorizationPolicy>;
  readonly trace: PolicyTrace;
}

export type PolicyValidationError =
  | { readonly code: "invalid_field"; readonly field: string; readonly message: string }
  | { readonly code: "unknown_authorization_condition"; readonly field: string; readonly condition: string }
  | { readonly code: "unsupported_version"; readonly version: number };

export type PolicyResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: PolicyValidationError };
