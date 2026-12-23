import { describe, expect, it } from "vitest";
import { formatPeerKey, parsePeerKey } from "../identity/foundation/peer-key.js";
import { nodeIdFromPeerKey, peerKeyFromNodeId } from "./node-key.js";

describe("node key mapping", () => {
  it("maps canonical node ids both ways", () => {
    const nodeId = "ab".repeat(32);
    const key = peerKeyFromNodeId(nodeId);
    expect(key).toBe(`ed25519-v1:${nodeId}`);
    if (!key) throw new Error("missing peer key");
    expect(nodeIdFromPeerKey(key)).toBe(nodeId);
  });

  it("refuses unknown schemes and invalid node ids", () => {
    const unknown = parsePeerKey("future-v1:1234");
    if (!unknown.ok) throw new Error("invalid test key");
    expect(nodeIdFromPeerKey(unknown.peer_key)).toBeUndefined();
    for (const id of ["AB".repeat(32), "a".repeat(63), "g".repeat(64), "ed25519-v1:aa"]) {
      expect(peerKeyFromNodeId(id)).toBeUndefined();
    }
  });

  it("formats keys through the foundation parser", () => {
    expect(formatPeerKey("ed25519-v1", new Uint8Array(32).fill(0xab)))
      .toEqual(parsePeerKey(`ed25519-v1:${"ab".repeat(32)}`));
    expect(formatPeerKey("ed25519-v1", new Uint8Array(1))).toEqual({ ok: false, error: "invalid_length" });
    expect(formatPeerKey("bad", new Uint8Array([1]))).toEqual({ ok: false, error: "invalid_scheme" });
  });
});
