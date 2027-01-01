import { describe, expect, it } from "vitest";

import {
  buildFriendShareUrl,
  buildNodeShareUrl,
  extractNodeId,
  extractNodeIdStrict,
  isValidNodeId,
  parseFriendLink,
  parsePeerAddress,
} from "./peer-addr.js";

const NODE_ID = "ab".repeat(32);

describe("friend profile links", () => {
  it.each([
    ["https://hello.example", "https://hello.example/"],
    ["https://another.example/hello?existing=1#old", "https://another.example/hello/?existing=1"],
  ])("round-trips the id through %s", (base, expected) => {
    const id = `ed25519-v1:${NODE_ID}`;
    const link = buildFriendShareUrl(NODE_ID.toUpperCase(), ["http://not-https.test", base])!;
    expect(link).toBe(`${expected}#friend/${id}`);
    expect(parseFriendLink(link)).toBe(id);
    expect(parseFriendLink(new URL(link).hash)).toBe(id);
  });

  it("leaves absent and invalid bases and unrelated links unclassified", () => {
    expect(buildFriendShareUrl(NODE_ID)).toBeUndefined();
    expect(buildFriendShareUrl(NODE_ID, ["http://hello.example", "/relative", "tauri://localhost"])).toBeUndefined();
    expect(buildFriendShareUrl("not-an-id", ["https://hello.example"])).toBeUndefined();
    for (const input of ["#settings", "#share/invite", "#friend/not-an-id",
      `http://hello.example/#friend/${NODE_ID}`, `#friend/${NODE_ID}/extra`]) {
      expect(parseFriendLink(input)).toBeUndefined();
    }
  });
});

describe("isValidNodeId", () => {
  it("accepts a 64-hex id (either case, surrounding whitespace ok)", () => {
    expect(isValidNodeId(NODE_ID)).toBe(true);
    expect(isValidNodeId(` ${NODE_ID.toUpperCase()} `)).toBe(true);
    expect(isValidNodeId(` ed25519-v1:${NODE_ID.toUpperCase()} `)).toBe(true);
  });

  it("rejects wrong lengths and non-hex", () => {
    expect(isValidNodeId(NODE_ID.slice(1))).toBe(false);
    expect(isValidNodeId("z".repeat(64))).toBe(false);
    expect(isValidNodeId(`ed25519-v1-v1:${NODE_ID}`)).toBe(false);
    expect(isValidNodeId("")).toBe(false);
  });
});

describe("extractNodeId", () => {
  it("passes a bare id through", () => {
    expect(extractNodeId(NODE_ID)).toBe(NODE_ID);
    expect(extractNodeId(` ed25519-v1:${NODE_ID.toUpperCase()} `)).toBe(NODE_ID);
  });

  it("reads node_id or id out of a json endpoint blob", () => {
    expect(extractNodeId(JSON.stringify({ node_id: NODE_ID, relay_url: "x" }))).toBe(NODE_ID);
    expect(extractNodeId(JSON.stringify({ id: NODE_ID }))).toBe(NODE_ID);
    expect(extractNodeId(JSON.stringify({ id: ` ed25519-v1:${NODE_ID.toUpperCase()} ` }))).toBe(NODE_ID);
  });

  it("falls back to the raw value when unparseable", () => {
    expect(extractNodeId("not json")).toBe("not json");
    expect(extractNodeIdStrict("not json")).toBeNull();
    expect(extractNodeIdStrict(JSON.stringify({ id: NODE_ID }))).toBe(NODE_ID);
  });
});

describe("buildNodeShareUrl", () => {
  it("uses the extracted node id and configured web host", () => {
    expect(buildNodeShareUrl(NODE_ID, "https://share.example")).toBe(
      `https://share.example/?r=ed25519-v1:${NODE_ID}`,
    );
    expect(buildNodeShareUrl(JSON.stringify({ node_id: NODE_ID }), "https://share.example")).toBe(
      `https://share.example/?r=ed25519-v1:${NODE_ID}`,
    );
  });
});

describe("parsePeerAddress", () => {
  it("classifies a bare node id as p2p", () => {
    expect(parsePeerAddress(` ${NODE_ID} `)).toEqual({ type: "p2p", peerAddr: NODE_ID });
    expect(parsePeerAddress(`ed25519-v1:${NODE_ID.toUpperCase()}`)).toEqual({ type: "p2p", peerAddr: NODE_ID });
  });

  it("does not interpret other peer-key schemes as iroh or HTTP", () => {
    expect(parsePeerAddress("future-v1:abcd")).toBeNull();
    expect(parsePeerAddress(JSON.stringify({ id: "future-v1:abcd" }))).toBeNull();
    expect(parsePeerAddress(JSON.stringify({ id: "z".repeat(64) }))).toBeNull();
  });

  it("classifies a json endpoint blob as p2p, keeping the blob intact", () => {
    const blob = JSON.stringify({ id: NODE_ID, relay_url: "https://r.example" });
    expect(parsePeerAddress(blob)).toEqual({ type: "p2p", peerAddr: blob });
    const padded = JSON.stringify({ id: ` ed25519-v1:${NODE_ID.toUpperCase()} `, relay_url: "https://r.example" });
    expect(parsePeerAddress(padded)).toEqual({ type: "p2p", peerAddr: blob });
  });

  it("json without an id field falls through to http", () => {
    const result = parsePeerAddress('{"foo": 1}');
    expect(result?.type).toBe("http");
  });

  it("normalizes http input: default scheme + trailing slash trim", () => {
    expect(parsePeerAddress("music.example.com/")).toEqual({
      type: "http",
      url: "https://music.example.com",
    });
    expect(parsePeerAddress("music.example.com", "http")).toEqual({
      type: "http",
      url: "http://music.example.com",
    });
    expect(parsePeerAddress("https://music.example.com//")).toEqual({
      type: "http",
      url: "https://music.example.com",
    });
  });

  it("returns null for empty input", () => {
    expect(parsePeerAddress("   ")).toBeNull();
  });
});
