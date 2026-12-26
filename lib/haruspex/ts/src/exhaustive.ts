/**
 * growing unions:
 * - CoreMessage (`protocol/messages.ts:325`) message kinds
 * - DecodeOutcome (`protocol/codec.ts:30`) decode outcomes
 * - UnsupportedReason (`protocol/tolerant.ts:7`) unsupported reasons
 * - GossipDigestPendingKnock (`protocol/messages.ts:91`) digest entry
 * - GossipDigestProfileEntry (`protocol/messages.ts:99`) digest entry
 * - GossipDigestPendingFriendRequest (`protocol/messages.ts:116`) digest entry
 * - GossipDigestFriendRequestOutcome (`protocol/messages.ts:130`) digest entry
 * - FriendzMessage (`protocol/codec.ts:26`) message envelope
 * - WireRole (`protocol/messages.ts:31`) authorizing
 * - WireKnockStatus (`protocol/messages.ts:35`) authorizing
 * - BrowseCapability (`protocol/messages.ts:39`) capability
 * - WireKnockScope (`protocol/messages.ts:76`) authorizing scope kind
 * - KnockDirection (`knock/types.ts:13`) direction
 * - KnockStatus (`knock/types.ts:16`) status
 * - KnockScope (`knock/types.ts:26`) authorizing scope kind
 * - FreqholeRole (`permissions/role-table.ts:11`) role
 * - AccessRule (`permissions/access.ts:47`) authorizing
 * - ShareTokenPayload (`share/codec.ts:71`) share kind
 * - ShareInputDetection (`share/detect.ts:12`) detection
 * - LychgateTarget (`lychgate/client.ts:22`) target
 * - MemberAction (`lychgate/client.ts:65`) action
 * - EndpointState (`state/endpoint-control.ts:12`) state
 * - AddPeerState (`flows/add-peer/types.ts:78`) state
 * - AddPeerEvent (`flows/add-peer/types.ts:126`) event
 * - AddPeerEffect (`flows/add-peer/types.ts:188`) effect
 * - ConnectionOutcome (`flows/add-peer/types.ts:112`) outcome
 * - KnockStatusOutcome (`flows/add-peer/types.ts:119`) outcome
 * - PendingRemoteStage (`flows/add-peer/types.ts:17`) stage
 * - LinkDeviceMode (`flows/link-device/runner.ts:1`) mode
 * - LinkDeviceStage (`flows/link-device/runner.ts:2`) stage
 * - AddPasskeyMode (`solid/profile.ts:47`) mode
 *
 * match a growing union with an explicit default: assertUnreachable when an
 * unknown value can only be a bug in this package, denyUnknown when the
 * union decides access, and a real branch for an informational union's
 * `{ unknown }` member.
 */

/** compile-time exhaustiveness plus a loud runtime failure: for a union member this code cannot know, which can only be a bug here. */
export function assertUnreachable(value: never, context?: string): never {
  let text: string;
  try {
    const serialized = JSON.stringify(value);
    text = serialized === undefined ? String(value) : serialized;
  } catch {
    text = String(value);
  }
  throw new Error(`unreachable${context ? ` (${context})` : ""}: ${text}`);
}

/** compile-time exhaustiveness plus fail-closed: for a union that decides access. returns false (deny) for a value this code does not know. */
export function denyUnknown(_value: never): false {
  return false;
}
