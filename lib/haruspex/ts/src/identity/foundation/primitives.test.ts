import { describe, expect, it } from "vitest";

import {
  canonicalSuiteId,
  canonicalText,
  endpointKindToWire,
  legacyFriendRecordId,
  parseEndpointKind,
  parsePeerKey,
  parseSuiteId,
  peerKeyFriendRecordId,
  peerKeyFromLegacyIrohNodeId,
  suiteCanonicalRef,
} from "./index.js";
import type {
  EndpointKind,
  IrohNodeId,
  PeerKey,
  SuiteId,
} from "./types.js";
import * as legacyPeerKeyExports from "./peer-key.js";
import * as identityExports from "../index.js";

describe("peer key primitives", () => {
  it("round trips ed25519 keys", () => {
    const text = `ed25519-v1:${"11".repeat(32)}`;
    const parsed = parsePeerKey(text);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.peer_key).toBe(text);
      expect(parsed.parsed.scheme).toEqual({ id: "ed25519-v1", version: 1 });
      expect(parsed.parsed.public_key).toEqual(new Uint8Array(32).fill(0x11));
    }
  });

  it("canonicalizes bare, padded and uppercase key text", () => {
    const canonical = `ed25519-v1:${"ab".repeat(32)}`;
    for (const text of [canonical, "AB".repeat(32), ` \ned25519-v1:${"AB".repeat(32)} `, ` \t${"ab".repeat(32)} \n`]) {
      const parsed = parsePeerKey(text);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(parsed.peer_key).toBe(canonical);
        expect(parsePeerKey(parsed.peer_key)).toEqual(parsed);
        expect(canonicalText(text as PeerKey)).toEqual({ ok: true, text: canonical });
      }
    }
    for (const text of ["a".repeat(63), "g".repeat(64), `unknown:${"ab".repeat(32)}`]) {
      expect(parsePeerKey(text).ok).toBe(false);
    }
  });

  it("round trips p256 keys and validates shape", () => {
    const valid = `p256-v1:${"04"}${"00".repeat(64)}`;
    const parsed = parsePeerKey(valid);
    expect(parsed.ok).toBe(true);
    expect(parsePeerKey(`p256-v1:${"05"}${"00".repeat(64)}`)).toEqual({
      ok: false,
      error: "invalid_encoding",
    });
    expect(parsePeerKey("p256-v1:05")).toEqual({
      ok: false,
      error: "invalid_length",
    });
  });

  it("preserves unknown versioned schemes", () => {
    const text = "ml-dsa-65-v1:010203";
    expect(parsePeerKey(text)).toEqual({
      ok: true,
      peer_key: text,
      parsed: {
        scheme: { id: "ml-dsa-65", version: 1, wire_name: "ml-dsa-65-v1" },
        public_key: new Uint8Array([1, 2, 3]),
      },
    });
  });

  it("rejects malformed peer key encodings", () => {
    for (const text of [
      "ed25519-v1:aa",
      "ed25519-v1:AA",
      "ed25519-v1:0",
      "ed25519-v1:",
      "ed25519-v1:gg",
      "ED25519-v1:aa",
      "ed25519:v1",
      "ed25519-v1:aa:bb",
    ]) {
      expect(parsePeerKey(text).ok).toBe(false);
    }
  });

  it("produces stable canonical peer record ids", () => {
    const text = `ed25519-v1:${"11".repeat(32)}`;
    const key = text as PeerKey;
    expect(canonicalText(key)).toEqual({ ok: true, text });
    expect(peerKeyFriendRecordId(key)).toEqual({
      ok: true,
      record_id: "peer:a7680ffbbfa6e2143da539c9a0bff6315840c10e64594a7bbb8de2d54aaf8661",
    });
  });

  it("returns typed errors for forced-cast invalid peer keys", () => {
    expect(canonicalText("ed25519-v1:AA" as PeerKey)).toEqual({
      ok: false,
      error: "invalid_length",
    });
    expect(peerKeyFriendRecordId({} as PeerKey)).toEqual({
      ok: false,
      error: "invalid_encoding",
    });
  });
});

describe("legacy iroh primitives", () => {
  it("requires the exact migration fact and a 64-character node id", () => {
    const valid: IrohNodeId = { transport: "iroh", node_id: "ab".repeat(32) };
    expect(peerKeyFromLegacyIrohNodeId(valid, "legacy_ed25519_v1_verified")).toEqual({
      ok: true,
      peer_key: `ed25519-v1:${"ab".repeat(32)}`,
    });
    expect(peerKeyFromLegacyIrohNodeId(
      { transport: "iroh", node_id: "AB".repeat(32) },
      "legacy_ed25519_v1_verified",
    )).toEqual({ ok: true, peer_key: `ed25519-v1:${"ab".repeat(32)}` });
    expect(peerKeyFromLegacyIrohNodeId(
      valid,
      "other_fact" as "legacy_ed25519_v1_verified",
    )).toEqual({ ok: false, error: "migration_fact_not_applicable" });
    expect(peerKeyFromLegacyIrohNodeId(
      { transport: "iroh", node_id: `future-v1:${"ab".repeat(27)}` },
      "legacy_ed25519_v1_verified",
    )).toEqual({ ok: false, error: "invalid_node_id" });
  });

  it("hex-encodes exact legacy node id utf-8 bytes without migration constraints", () => {
    expect(legacyFriendRecordId({ transport: "iroh", node_id: "a".repeat(64) })).toEqual({
      ok: true,
      record_id: `legacy:${"61".repeat(64)}`,
    });
    expect(legacyFriendRecordId({ transport: "iroh", node_id: "not-a-legacy-hex-id" })).toEqual({
      ok: true,
      record_id: `legacy:${"6e6f742d612d6c65676163792d6865782d6964"}`,
    });
    expect(legacyFriendRecordId({ transport: "iroh", node_id: "clé" })).toEqual({
      ok: true,
      record_id: "legacy:636cc3a9",
    });
  });

  it("preserves the existing identity and peer-key exports", () => {
    expect(identityExports.legacyFriendRecordId).toBe(legacyFriendRecordId);
    expect(identityExports.peerKeyFromLegacyIrohNodeId).toBe(peerKeyFromLegacyIrohNodeId);
    expect(legacyPeerKeyExports.legacyFriendRecordId).toBe(legacyFriendRecordId);
    expect(legacyPeerKeyExports.peerKeyFromLegacyIrohNodeId).toBe(peerKeyFromLegacyIrohNodeId);
  });

  it("rejects invalid legacy transport and node id types", () => {
    expect(peerKeyFromLegacyIrohNodeId(
      { transport: "other", node_id: "ab" } as unknown as IrohNodeId,
      "legacy_ed25519_v1_verified",
    )).toEqual({ ok: false, error: "invalid_node_id" });
    expect(legacyFriendRecordId(
      { transport: "iroh", node_id: 12 } as unknown as IrohNodeId,
    )).toEqual({ ok: false, error: "invalid_node_id" });
  });
});

describe("suite primitives", () => {
  it("maps only exact version-1 suite pairs to known suites", () => {
    for (const id of [
      "ed25519-v1",
      "p256-v1",
      "aes-256-gcm-v1",
      "hkdf-sha256-v1",
      "p256-ecdh-hkdf-sha256-v1",
      "sha256-v1",
    ]) {
      const parsed = parseSuiteId(id, 1);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(parsed.suite.kind).toBe("known");
        expect(suiteCanonicalRef(parsed.suite)).toEqual({
          ok: true,
          suite_ref: { id, version: 1 },
        });
      }
    }
  });

  it("preserves unknown suite pairs", () => {
    for (const [id, version] of [
      ["future-thing-v2", 7],
      ["", 0],
      ["SHA256-v1", 1],
      ["Future/Suite !", 0xffffffff],
      ["sha256-v1", 2],
    ] as const) {
      const suite: SuiteId = { kind: "unknown", id, version };
      expect(parseSuiteId(id, version)).toEqual({ ok: true, suite });
      expect(canonicalSuiteId(suite)).toEqual({ ok: true, suite: null });
      expect(suiteCanonicalRef(suite)).toEqual({
        ok: true,
        suite_ref: { id, version },
      });
    }
  });

  it("rejects non-string suite ids and invalid u32 values", () => {
    for (const [id, version] of [
      [123, 1],
      ["unknown", -1],
      ["unknown", 1.5],
      ["unknown", 0x100000000],
      ["unknown", NaN],
      ["unknown", Infinity],
      ["unknown", "1"],
    ]) {
      const suite = { kind: "unknown", id, version } as SuiteId;
      expect(parseSuiteId(id as string, version as number)).toEqual({
        ok: false,
        error: "invalid_suite",
      });
      expect(canonicalSuiteId(suite)).toEqual({ ok: false, error: "invalid_suite" });
      expect(suiteCanonicalRef(suite)).toEqual({ ok: false, error: "invalid_suite" });
    }
  });

  it("rejects direct unknown suites that collide with known pairs", () => {
    const suite: SuiteId = { kind: "unknown", id: "sha256-v1", version: 1 };
    expect(canonicalSuiteId(suite)).toEqual({ ok: false, error: "invalid_suite" });
    expect(suiteCanonicalRef(suite)).toEqual({
      ok: false,
      error: "known_pair_as_unknown",
    });
  });
});

describe("endpoint primitives", () => {
  it("round trips known and unknown endpoint kinds", () => {
    for (const [wireName, kind] of [
      ["iroh", "iroh"],
      ["https", "https"],
      ["dns", "dns"],
      ["hub", "hub"],
      ["mesh-plus", { unknown: "mesh-plus" }],
    ] as const) {
      expect(parseEndpointKind(wireName)).toEqual({ ok: true, kind });
      expect(endpointKindToWire(kind)).toEqual({ ok: true, wire_name: wireName });
    }
  });

  it("rejects directly constructed unknown kinds with known names", () => {
    for (const wireName of ["iroh", "https", "dns", "hub"]) {
      const kind: EndpointKind = { unknown: wireName };
      expect(endpointKindToWire(kind)).toEqual({
        ok: false,
        error: "known_endpoint_as_unknown",
      });
    }
  });

  it("returns typed errors for malformed runtime endpoint kinds", () => {
    expect(parseEndpointKind(12 as unknown as string)).toEqual({
      ok: false,
      error: "invalid_endpoint_kind",
    });
    expect(endpointKindToWire({ unknown: 12 } as unknown as EndpointKind)).toEqual({
      ok: false,
      error: "invalid_endpoint_kind",
    });
  });
});
