import { sha256 } from "@noble/hashes/sha256.js";

import type {
  EndpointKind,
  IrohNodeId,
  KeyScheme,
  KnownSuiteId,
  LegacyIrohMigrationFact,
  PeerKey,
  PeerKeyErrorCode,
  PeerKeyParseResult,
  SuiteId,
  SuiteRef,
  UnknownSuiteId,
} from "./types.js";

export function parsePeerKey(text: string): PeerKeyParseResult {
  if (typeof text !== "string") {
    return { ok: false, error: "invalid_encoding" };
  }
  if (text.split(":").length !== 2) {
    return { ok: false, error: "invalid_encoding" };
  }
  const colon = text.indexOf(":");
  const token = text.slice(0, colon);
  const hexText = text.slice(colon + 1);
  if (
    hexText.length === 0 ||
    hexText.length % 2 !== 0 ||
    !/^[0-9a-f]+$/.test(hexText)
  ) {
    return { ok: false, error: "invalid_encoding" };
  }

  const publicKey = new Uint8Array(hexText.length / 2);
  for (let index = 0; index < hexText.length; index += 2) {
    publicKey[index / 2] = Number.parseInt(hexText.slice(index, index + 2), 16);
  }

  if (token === "ed25519-v1") {
    if (publicKey.length !== 32) {
      return { ok: false, error: "invalid_length" };
    }
    return {
      ok: true,
      peer_key: text as PeerKey,
      parsed: { scheme: { id: "ed25519-v1", version: 1 }, public_key: publicKey },
    };
  }
  if (token === "p256-v1") {
    if (publicKey.length !== 65) {
      return { ok: false, error: "invalid_length" };
    }
    if (publicKey[0] !== 0x04) {
      return { ok: false, error: "invalid_encoding" };
    }
    return {
      ok: true,
      peer_key: text as PeerKey,
      parsed: { scheme: { id: "p256-v1", version: 1 }, public_key: publicKey },
    };
  }

  const parsedScheme = parseUnknownScheme(token);
  if (!parsedScheme) {
    return { ok: false, error: "invalid_scheme" };
  }
  if (publicKey.length === 0) {
    return { ok: false, error: "invalid_length" };
  }
  const scheme: KeyScheme = {
    id: parsedScheme.id,
    version: parsedScheme.version,
    wire_name: token,
  };
  return {
    ok: true,
    peer_key: text as PeerKey,
    parsed: { scheme, public_key: publicKey },
  };
}

function parseUnknownScheme(token: string): { id: string; version: number } | null {
  const marker = token.lastIndexOf("-v");
  if (marker <= 0) return null;
  const id = token.slice(0, marker);
  const versionText = token.slice(marker + 2);
  if (
    !validSchemeId(id) ||
    versionText.length === 0 ||
    (versionText.length > 1 && versionText.startsWith("0")) ||
    !/^[0-9]+$/.test(versionText)
  ) {
    return null;
  }
  const version = Number(versionText);
  if (!Number.isInteger(version) || version === 0 || version > 0xffffffff) {
    return null;
  }
  return { id, version };
}

function validSchemeId(id: string): boolean {
  if (id.length === 0) return false;
  const segments = id.split("-");
  return segments.every(
    (segment) =>
      segment.length > 0 &&
      /^[a-z0-9]+$/.test(segment),
  );
}

export function canonicalText(peerKey: PeerKey):
  | { ok: true; text: string }
  | { ok: false; error: PeerKeyErrorCode } {
  if (typeof peerKey !== "string") {
    return { ok: false, error: "invalid_encoding" };
  }
  const parsed = parsePeerKey(peerKey);
  if (!parsed.ok) {
    return { ok: false, error: parsed.error };
  }
  return { ok: true, text: peerKey };
}

export function peerKeyFriendRecordId(peerKey: PeerKey):
  | { ok: true; record_id: string }
  | { ok: false; error: PeerKeyErrorCode } {
  const canonical = canonicalText(peerKey);
  if (!canonical.ok) return canonical;
  const bytes = new TextEncoder().encode(canonical.text);
  const digest = sha256(bytes);
  return { ok: true, record_id: `peer:${hexEncode(digest)}` };
}

export function peerKeyFromLegacyIrohNodeId(
  nodeId: IrohNodeId,
  migrationFact: LegacyIrohMigrationFact,
):
  | { ok: true; peer_key: PeerKey }
  | { ok: false; error: "invalid_node_id" | "migration_fact_not_applicable" } {
  if (migrationFact !== "legacy_ed25519_v1_verified") {
    return { ok: false, error: "migration_fact_not_applicable" };
  }
  if (
    !nodeId ||
    typeof nodeId !== "object" ||
    nodeId.transport !== "iroh" ||
    typeof nodeId.node_id !== "string" ||
    nodeId.node_id.length !== 64 ||
    !/^[0-9a-f]{64}$/.test(nodeId.node_id)
  ) {
    return { ok: false, error: "invalid_node_id" };
  }
  const publicKey = hexDecode(nodeId.node_id);
  if (!publicKey) {
    return { ok: false, error: "invalid_node_id" };
  }
  const peerKey = `ed25519-v1:${nodeId.node_id}` as PeerKey;
  return { ok: true, peer_key: peerKey };
}

export function legacyFriendRecordId(nodeId: IrohNodeId):
  | { ok: true; record_id: string }
  | { ok: false; error: "invalid_node_id" } {
  if (
    !nodeId ||
    typeof nodeId !== "object" ||
    nodeId.transport !== "iroh" ||
    typeof nodeId.node_id !== "string"
  ) {
    return { ok: false, error: "invalid_node_id" };
  }
  const bytes = new TextEncoder().encode(nodeId.node_id);
  return { ok: true, record_id: `legacy:${hexEncode(bytes)}` };
}

const knownSuites: ReadonlyArray<{ id: string; version: number }> = [
  { id: "ed25519-v1", version: 1 },
  { id: "p256-v1", version: 1 },
  { id: "aes-256-gcm-v1", version: 1 },
  { id: "hkdf-sha256-v1", version: 1 },
  { id: "p256-ecdh-hkdf-sha256-v1", version: 1 },
  { id: "sha256-v1", version: 1 },
];

export function parseSuiteId(
  id: string,
  version: number,
): { ok: true; suite: SuiteId } | { ok: false; error: "invalid_suite" } {
  if (
    typeof id !== "string" ||
    typeof version !== "number" ||
    !Number.isInteger(version) ||
    version < 0 ||
    version > 0xffffffff
  ) {
    return { ok: false, error: "invalid_suite" };
  }
  const known = knownSuites.find((suite) => suite.id === id && suite.version === version);
  if (known) {
    return {
      ok: true,
      suite: { kind: "known", id: known.id, version: known.version } as KnownSuiteId,
    };
  }
  const unknown: UnknownSuiteId = { kind: "unknown", id, version };
  return { ok: true, suite: unknown };
}

export function canonicalSuiteId(suite: SuiteId):
  | { ok: true; suite: KnownSuiteId | null }
  | { ok: false; error: "invalid_suite" } {
  if (!suite || typeof suite !== "object") {
    return { ok: false, error: "invalid_suite" };
  }
  if (suite.kind === "known") {
    const parsed = parseSuiteId(suite.id, suite.version);
    if (!parsed.ok || parsed.suite.kind !== "known") {
      return { ok: false, error: "invalid_suite" };
    }
    return { ok: true, suite: parsed.suite };
  }
  if (suite.kind === "unknown") {
    if (
      typeof suite.id !== "string" ||
      typeof suite.version !== "number" ||
      !Number.isInteger(suite.version) ||
      suite.version < 0 ||
      suite.version > 0xffffffff
    ) {
      return { ok: false, error: "invalid_suite" };
    }
    if (knownSuites.some((known) => known.id === suite.id && known.version === suite.version)) {
      return { ok: false, error: "invalid_suite" };
    }
    return { ok: true, suite: null };
  }
  return { ok: false, error: "invalid_suite" };
}

export function suiteCanonicalRef(suite: SuiteId):
  | { ok: true; suite_ref: SuiteRef }
  | { ok: false; error: "invalid_suite" | "known_pair_as_unknown" } {
  if (!suite || typeof suite !== "object") {
    return { ok: false, error: "invalid_suite" };
  }
  if (suite.kind === "known") {
    const canonical = canonicalSuiteId(suite);
    if (!canonical.ok) return canonical;
    if (!canonical.suite) return { ok: false, error: "invalid_suite" };
    return {
      ok: true,
      suite_ref: { id: canonical.suite.id, version: canonical.suite.version },
    };
  }
  if (suite.kind !== "unknown") {
    return { ok: false, error: "invalid_suite" };
  }
  if (
    typeof suite.id !== "string" ||
    typeof suite.version !== "number" ||
    !Number.isInteger(suite.version) ||
    suite.version < 0 ||
    suite.version > 0xffffffff
  ) {
    return { ok: false, error: "invalid_suite" };
  }
  if (knownSuites.some((known) => known.id === suite.id && known.version === suite.version)) {
    return { ok: false, error: "known_pair_as_unknown" };
  }
  return { ok: true, suite_ref: { id: suite.id, version: suite.version } };
}

export function parseEndpointKind(wireName: string):
  | { ok: true; kind: EndpointKind }
  | { ok: false; error: "invalid_endpoint_kind" } {
  if (typeof wireName !== "string") {
    return { ok: false, error: "invalid_endpoint_kind" };
  }
  switch (wireName) {
    case "iroh":
      return { ok: true, kind: "iroh" };
    case "https":
      return { ok: true, kind: "https" };
    case "dns":
      return { ok: true, kind: "dns" };
    case "hub":
      return { ok: true, kind: "hub" };
    default:
      return { ok: true, kind: { unknown: wireName } };
  }
}

export function endpointKindToWire(kind: EndpointKind):
  | { ok: true; wire_name: string }
  | { ok: false; error: "invalid_endpoint_kind" | "known_endpoint_as_unknown" } {
  if (typeof kind === "string") {
    if (kind === "iroh" || kind === "https" || kind === "dns" || kind === "hub") {
      return { ok: true, wire_name: kind };
    }
    return { ok: false, error: "invalid_endpoint_kind" };
  }
  if (!kind || typeof kind !== "object" || typeof kind.unknown !== "string") {
    return { ok: false, error: "invalid_endpoint_kind" };
  }
  if (["iroh", "https", "dns", "hub"].includes(kind.unknown)) {
    return { ok: false, error: "known_endpoint_as_unknown" };
  }
  return { ok: true, wire_name: kind.unknown };
}

function hexEncode(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) {
    text += byte.toString(16).padStart(2, "0");
  }
  return text;
}

function hexDecode(text: string): Uint8Array | null {
  const bytes = new Uint8Array(text.length / 2);
  for (let index = 0; index < text.length; index += 2) {
    bytes[index / 2] = Number.parseInt(text.slice(index, index + 2), 16);
  }
  return bytes;
}
