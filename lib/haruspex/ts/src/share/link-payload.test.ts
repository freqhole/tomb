import { describe, expect, it } from "vitest";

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
    const withNodeId = { ...payload, link_node_id: "node-1" };
    expect(decodeLinkPayload(encodeLinkPayload(withNodeId))).toEqual(withNodeId);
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
});
