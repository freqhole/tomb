import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const expectedRecordings = [
  "applyIncomingFriendRequest-reciprocal-accept",
  "applyIncomingFriendRequest-resend-original",
  "applyIncomingFriendRequest-resend-refresh",
  "applyIncomingFriendRequest-sticky-hub",
  "applyRelayedOutboundRequestUpdate-identity",
  "approveKnock-approved",
  "computeAndSendGossipDigest-relay-active-first-peer",
  "computeAndSendGossipDigest-relay-active-second-peer",
  "computeAndSendGossipDigest-relay-expired",
  "declineKnock-rejected",
  "mergeGossipDigestKnocks-relayed",
  "mergeGossipDigestProfiles-relayed",
  "onGossipDigest-outcome-folded",
  "onGossipDigest-relay-request",
  "onGossipDigest-two-holder-relay",
  "pruneExpiredFriendRequestRelay-expired",
];

const recordingMappings = {
  "applyIncomingFriendRequest-reciprocal-accept":
    "legacy inbound ingress; no requestId, so it cannot be dispatched as a correlated modern event",
  "applyIncomingFriendRequest-resend-original":
    "legacy inbound ingress; no requestId, so it cannot be dispatched as a correlated modern event",
  "applyIncomingFriendRequest-resend-refresh":
    "legacy inbound ingress; no requestId, so it cannot be dispatched as a correlated modern event",
  "applyIncomingFriendRequest-sticky-hub":
    "legacy inbound ingress; no requestId, so it cannot be dispatched as a correlated modern event",
  "applyRelayedOutboundRequestUpdate-identity":
    "legacy relayed outbound profile update without requestId; not a current SocialEvent",
  "approveKnock-approved": "knock-owned K lane; not a social decision fixture",
  "computeAndSendGossipDigest-relay-active-first-peer":
    "relay planner golden; B4 planner coverage, not a SocialEvent decision",
  "computeAndSendGossipDigest-relay-active-second-peer":
    "relay planner golden; B4 planner coverage, not a SocialEvent decision",
  "computeAndSendGossipDigest-relay-expired":
    "relay planner golden; B4 planner coverage, not a SocialEvent decision",
  "declineKnock-rejected": "knock-owned K lane; not a social decision fixture",
  "mergeGossipDigestKnocks-relayed": "knock-owned K lane; not a social decision fixture",
  "mergeGossipDigestProfiles-relayed":
    "application profile ingestion; not a social decision fixture",
  "onGossipDigest-outcome-folded":
    "legacy outcome ingress has no requestId; cannot be dispatched as a correlated modern event",
  "onGossipDigest-relay-request":
    "legacy relayed request ingress has no requestId; cannot be dispatched as a correlated modern event",
  "onGossipDigest-two-holder-relay":
    "codec-only W29 fixture; legacy payload has no requestId and is never dispatched or relayed",
  "pruneExpiredFriendRequestRelay-expired":
    "legacy relay-pruning evidence; missing request identity prevents a complete modern decision fixture",
};

const fixtureName = "legacy-core-relay-missing-request-id";
const requiredFacts = [
  "is_friend",
  "has_outbound_request",
  "friend_status",
  "known_identity",
  "vouched_sources",
  "access",
  "relayed_by",
  "valid_invite_code",
];
const requiredSnapshot = [
  "local_peer",
  "policy",
  "edges",
  "pending_requests",
  "outbound_requests",
  "relayed_requests",
  "relayed_outcomes",
  "rate_windows",
  "relay_items",
  "group_memberships",
];
const legacyPayload =
  '{"expiresAt":"2026-03-03T03:04:05.000Z","fromAvatarDataUrl":"","fromBio":"requester bio","fromNodeId":"ed25519-v1:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc","fromUsername":"alice","requestedAt":"2026-01-02T03:04:05.000Z","toNodeId":"ed25519-v1:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"}';
const legacyPayloadFields = [
  "expiresAt",
  "fromAvatarDataUrl",
  "fromBio",
  "fromNodeId",
  "fromUsername",
  "requestedAt",
  "toNodeId",
];

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const goldenDirectory = resolve(root, "../skein/loam/tests/golden");
const fixtureDirectory = resolve(root, "lib/haruspex/rust/fixtures/social");

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function sortedKeys(value) {
  return Object.keys(value).sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0
  );
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${sortedKeys(value)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function hasKeyDeep(value, expectedKey) {
  if (Array.isArray(value)) return value.some((entry) => hasKeyDeep(entry, expectedKey));
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(
    ([key, child]) => key === expectedKey || hasKeyDeep(child, expectedKey)
  );
}

function sameJson(left, right) {
  return canonicalJson(left) === canonicalJson(right);
}

async function readJson(path, label) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    throw new Error(`${label}: ${error.message}`);
  }
}

function validateFixture(fixture, filename) {
  const label = `fixture ${filename}`;
  assert(fixture && typeof fixture === "object" && !Array.isArray(fixture), `${label}: expected an object`);
  assert(fixture.name === filename, `${label}: name must match its filename`);
  for (const key of ["name", "intent", "policy", "snapshot", "event", "facts", "ids", "now", "expect"]) {
    assert(Object.hasOwn(fixture, key), `${label}: missing ${key}`);
  }
  assert(fixture.intent === "preserve" || fixture.intent === "fix", `${label}: invalid intent`);
  if (fixture.intent === "fix") {
    assert(typeof fixture.decision_id === "string" && fixture.decision_id.length > 0, `${label}: fix needs a decision_id`);
  } else {
    assert(!Object.hasOwn(fixture, "decision_id"), `${label}: preserve must not have a decision_id`);
  }
  assert(fixture.snapshot && typeof fixture.snapshot === "object", `${label}: invalid snapshot`);
  for (const key of requiredSnapshot) {
    assert(Object.hasOwn(fixture.snapshot, key), `${label}: snapshot missing ${key}`);
  }
  assert(fixture.facts && typeof fixture.facts === "object", `${label}: invalid facts`);
  for (const key of requiredFacts) {
    assert(Object.hasOwn(fixture.facts, key), `${label}: facts missing ${key}`);
  }
  assert(fixture.ids && typeof fixture.ids === "object", `${label}: invalid ids`);
  assert(typeof fixture.ids.event_key === "string" && fixture.ids.event_key.length > 0, `${label}: event_key must be nonempty`);
  assert(
    fixture.ids.values &&
      typeof fixture.ids.values === "object" &&
      !Array.isArray(fixture.ids.values) &&
      Object.values(fixture.ids.values).every((value) => typeof value === "string"),
    `${label}: ids.values must map to strings`
  );
  assert(Number.isSafeInteger(fixture.now) && fixture.now >= 0, `${label}: now must be a safe Unix-millisecond integer`);
  assert(fixture.expect && typeof fixture.expect === "object", `${label}: invalid expectation`);
  assert(fixture.expect.delta && Array.isArray(fixture.expect.delta.operations), `${label}: delta.operations must be an array`);
  assert(Array.isArray(fixture.expect.effects), `${label}: effects must be an array`);
}

function validateLegacyCodecFixture(fixture) {
  const item = fixture.event.item;
  assert(fixture.name === fixtureName && fixture.decision_id === "W29", "W29 fixture name or decision id changed");
  assert(sameJson(fixture.policy, {}), "W29 must use policy defaults");
  assert(fixture.event.type === "legacy_core_relay", "W29 must remain codec-only");
  assert(
    sameJson(sortedKeys(fixture.event), ["item", "type"]) &&
      sameJson(sortedKeys(item), ["deadline", "kind", "namespace", "payload", "size_bytes"]),
    "W29 event or relay-item fields changed"
  );
  assert(item.kind === "friend-request" && item.namespace === null, "W29 must use the core friend-request kind");
  assert(item.deadline === 1772507045000, "W29 relay deadline changed");
  assert(Array.isArray(item.payload) && item.payload.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255), "W29 payload must be a byte vector");

  const payloadBytes = Uint8Array.from(item.payload);
  const payloadText = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
  assert(payloadText === legacyPayload, "W29 payload bytes differ from the documented canonical payload");
  const payloadValue = JSON.parse(payloadText);
  assert(
    canonicalJson(payloadValue) === payloadText,
    "W29 payload is not canonical JSON per record::canonical_json key ordering"
  );
  const canonicalBytes = new TextEncoder().encode(canonicalJson(payloadValue));
  assert(canonicalBytes.length === item.size_bytes, "W29 size_bytes differs from canonical UTF-8 byte length");
  assert(item.size_bytes === 333, "W29 canonical UTF-8 payload must be 333 bytes");
  assert(
    JSON.stringify(sortedKeys(payloadValue)) === JSON.stringify(legacyPayloadFields),
    "W29 payload fields differ from the legacy request projection"
  );
  assert(!hasKeyDeep(payloadValue, "requestId") && !hasKeyDeep(payloadValue, "request_id"), "W29 must not fabricate a request id");
  assert(Date.parse(payloadValue.expiresAt) === item.deadline, "W29 relay deadline must match the payload expiry");
  assert(
    fixture.ids.event_key === `fixture:${fixtureName}` &&
      sameJson(fixture.ids.values, {}),
    "W29 ids must use the explicit fixture key and no generated values"
  );
  assert(
    sameJson(fixture.snapshot, {
      local_peer: `ed25519-v1:${"a".repeat(64)}`,
      policy: {},
      edges: [],
      pending_requests: [],
      outbound_requests: [],
      relayed_requests: [],
      relayed_outcomes: [],
      rate_windows: [],
      relay_items: [],
      group_memberships: null,
    }),
    "W29 snapshot changed"
  );
  assert(
    sameJson(fixture.facts, {
      is_friend: false,
      has_outbound_request: false,
      friend_status: null,
      known_identity: false,
      vouched_sources: [],
      access: [],
      relayed_by: null,
      valid_invite_code: false,
    }),
    "W29 facts changed"
  );
  assert(fixture.now === 1767323045000, "W29 now value changed");
  assert(
    sameJson(fixture.expect.delta, { operations: [], claim: null, rate_windows: [], policy_trace: [] }),
    "W29 must expect an empty delta"
  );
  assert(sameJson(fixture.expect.effects, []), "W29 must expect no effects");
  assert(
    sameJson(fixture.expect.legacy_core_relay, {
        parse: "known_without_request_id",
        request_id: null,
        queued: false,
        relayed: false,
        drop_reason: "missing_request_id",
      }),
    "W29 parse/drop expectation changed"
  );
}

async function main() {
  const recordingFiles = (await readdir(goldenDirectory))
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -5))
    .sort();
  assert(
    JSON.stringify(recordingFiles) === JSON.stringify([...expectedRecordings].sort()),
    `golden inventory differs: found ${recordingFiles.length} recordings`
  );

  for (const name of recordingFiles) {
    const recording = await readJson(join(goldenDirectory, `${name}.json`), `recording ${name}`);
    for (const key of ["fn", "stateIn", "event", "nowIso", "stateOut", "messagesOut"]) {
      assert(Object.hasOwn(recording, key), `recording ${name}: missing ${key}`);
    }
    assert(!hasKeyDeep(recording.event, "requestId"), `recording ${name}: event unexpectedly has a requestId`);
  }

  const fixtureFiles = (await readdir(fixtureDirectory))
    .filter((name) => name.endsWith(".json"))
    .sort();
  const fixtures = [];
  for (const filename of fixtureFiles) {
    const fixture = await readJson(join(fixtureDirectory, filename), `fixture ${filename}`);
    validateFixture(fixture, filename.slice(0, -5));
    if (fixture.name === fixtureName) validateLegacyCodecFixture(fixture);
    fixtures.push(fixture.name);
  }
  assert(fixtures.includes(fixtureName), "required W29 codec fixture is missing");
  assert(
    Object.keys(recordingMappings).length === expectedRecordings.length,
    "recording mapping table is incomplete"
  );

  const report = {
    source_count: recordingFiles.length,
    sources: recordingFiles.map((name) => ({ name, mapping: recordingMappings[name] })),
    fixture_count: fixtures.length,
    fixtures,
  };
  assert(report.sources.every((source) => source.mapping), "a recording has no fixture mapping");
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
