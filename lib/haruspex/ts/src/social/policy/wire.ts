import { isRecord } from "./json.js";

type Direction = "encode" | "decode";
type Transform = (value: unknown, direction: Direction) => unknown;

function object(
  renames: Readonly<Record<string, string>>,
  children: Readonly<Record<string, Transform>> = {},
): Transform {
  const reverse = new Map(Object.entries(renames).map(([name, wire]) => [wire, name]));
  return (value, direction) => {
    if (!isRecord(value)) return value;
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (direction === "decode" && Object.hasOwn(renames, key) && renames[key] !== key) {
        throw new Error(`noncanonical policy wire field: ${key}`);
      }
      if (direction === "encode" && reverse.has(key) && reverse.get(key) !== key) {
        throw new Error(`noncanonical policy body field: ${key}`);
      }
      const name = direction === "decode" ? reverse.get(key) ?? key : key;
      const target = direction === "encode" && Object.hasOwn(renames, name)
        ? renames[name]
        : name;
      if (Object.hasOwn(result, target)) throw new Error(`duplicate policy field: ${target}`);
      const child = Object.hasOwn(children, name) ? children[name] : undefined;
      Object.defineProperty(result, target, {
        value: child ? child(item, direction) : item,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return result;
  };
}

function array(child: Transform): Transform {
  return (value, direction) =>
    Array.isArray(value) ? Array.from(value, (entry) => child(entry, direction)) : value;
}

const condition = object({ minRole: "min_role" });
const rule = object({}, { when: condition });
const accept = object({
  digestsFrom: "digests_from",
  relayedRequests: "relayed_requests",
  gossipInvites: "gossip_invites",
  sharesFrom: "shares_from",
}, { rules: array(rule) });
const relayNamespaces = object({ defaultRule: "default" });
const relay = object({
  ttlDays: "ttl_days",
  outcomeRetentionDays: "outcome_retention_days",
  maxItemBytes: "max_item_bytes",
  maxBatchBytes: "max_batch_bytes",
}, { namespaces: relayNamespaces });
const profileRules = object({
  displayNameMaxChars: "display_name_max_chars",
  bioMaxChars: "bio_max_chars",
  bioMaxLines: "bio_max_lines",
  avatarMaxBytes: "avatar_max_bytes",
});
const boundsNamespaces = object({ defaultRule: "default_rule" });
const bounds = object({
  allowedRequestModes: "allowed_request_modes",
  allowedRelayedRequests: "allowed_relayed_requests",
  allowedGossipInvites: "allowed_gossip_invites",
  allowedShareAudiences: "allowed_share_audiences",
  acceptMinimumAction: "accept_minimum_action",
  allowedAcceptConditions: "allowed_accept_conditions",
  allowedProfileFields: "allowed_profile_fields",
  profileRules: "profile_rules",
  relayScope: "relay_scope",
  allowedNamespaces: "allowed_namespaces",
  allowedKinds: "allowed_kinds",
  maxItemBytes: "max_item_bytes",
  maxBatchBytes: "max_batch_bytes",
  maxTtlDays: "max_ttl_days",
  maxOutcomeRetentionDays: "max_outcome_retention_days",
  maxRequestsPerPeerPerHour: "max_requests_per_peer_per_hour",
  minTombstoneRetainDays: "min_tombstone_retain_days",
  allowedKnockAcceptFrom: "allowed_knock_accept_from",
  maxKnockRetryAfterHours: "max_knock_retry_after_hours",
}, { allowedNamespaces: boundsNamespaces, allowedKinds: boundsNamespaces, profileRules });

export const convertPolicyBodyWire = object(
  { requestMode: "request_mode", profileRules: "profile_rules", appBounds: "app_bounds" },
  {
    accept,
    profileRules,
    relay,
    limits: object({
      maxPendingPerPeer: "max_pending_per_peer",
      requestsPerPeerPerHour: "requests_per_peer_per_hour",
    }),
    tombstones: object({ retainDays: "retain_days" }),
    knock: object({
      acceptFrom: "accept_from",
      retryAfterHours: "retry_after_hours",
      expireAfterHours: "expire_after_hours",
    }),
    appBounds: bounds,
  },
);
