import { describe, expect, it, vi } from "vitest";

import { decodeLinkPayload, encodeLinkPayload } from "./link-payload.js";
import type { LinkPayload } from "./link-payload.js";

const payload: LinkPayload = {
  peer_addr: "peer-address",
  name: "remote",
  description: "a remote",
};

describe("link payload codec", () => {
  it("round-trips a payload without link_node_id", () => {
    const encoded = encodeLinkPayload(payload);
    expect(decodeLinkPayload(encoded)).toEqual(payload);
    expect(JSON.parse(atob(encoded))).not.toHaveProperty("link_node_id");
  });

  it("round-trips a payload with link_node_id", () => {
    const bare = "AB".repeat(32);
    const canonical = `ed25519-v1:${bare.toLowerCase()}`;
    const withNodeId = { ...payload, peer_addr: ` ${bare} `, link_node_id: ` ${bare} ` };
    expect(decodeLinkPayload(encodeLinkPayload(withNodeId))).toEqual({ ...withNodeId, peer_addr: canonical, link_node_id: canonical });
    expect(decodeLinkPayload(btoa(JSON.stringify(withNodeId)))).toEqual({ ...withNodeId, peer_addr: canonical, link_node_id: canonical });
  });

  it("normalizes endpoint keys without losing relay information", () => {
    const address = JSON.stringify({ node_id: "AB".repeat(32), relay_url: "https://relay.example" });
    const decoded = decodeLinkPayload(encodeLinkPayload({ ...payload, peer_addr: address }));
    expect(decoded && JSON.parse(decoded.peer_addr)).toEqual({
      node_id: `ed25519-v1:${"ab".repeat(32)}`, relay_url: "https://relay.example",
    });
  });

  it("decodes url-encoded input", () => {
    const encoded = encodeURIComponent(encodeLinkPayload(payload));
    expect(decodeLinkPayload(encoded)).toEqual(payload);
  });

  it("returns null for garbage", () => {
    expect(decodeLinkPayload("not a payload")).toBeNull();
  });

  it("returns null when required fields are missing", () => {
    expect(decodeLinkPayload(btoa(JSON.stringify({ peer_addr: "peer-address" })))).toBeNull();
    expect(decodeLinkPayload(btoa(JSON.stringify({ name: "remote" })))).toBeNull();
  });

  it("rejects unknown, missing and incorrectly typed fields", () => {
    for (const invalid of [
      { ...payload, extra: true },
      { peer_addr: payload.peer_addr, name: payload.name },
      { ...payload, description: 4 },
      { ...payload, link_node_id: ["nested"] },
      { ...payload, link_node_id: "node-1" },
      { ...payload, peer_addr: "" },
    ]) expect(decodeLinkPayload(btoa(JSON.stringify(invalid)))).toBeNull();
  });

  it("rejects oversized text before decoding", () => {
    const decode = vi.spyOn(globalThis, "atob");
    expect(decodeLinkPayload("a".repeat(16_385))).toBeNull();
    expect(decode).not.toHaveBeenCalled();
    decode.mockRestore();
  });
});
