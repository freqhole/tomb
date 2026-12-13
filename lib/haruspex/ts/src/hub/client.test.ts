import { describe, expect, it } from "vitest";
import { connectHub, parseHubTarget } from "./client.js";

describe("hub targets", () => {
  it("canonicalizes HTTPS and permits loopback development HTTP", () => {
    expect(parseHubTarget("https://EXAMPLE.com:443/hub/")).toEqual({
      type: "http",
      url: "https://example.com/hub",
    });
    expect(parseHubTarget("http://localhost:4177/")).toEqual({
      type: "http",
      url: "http://localhost:4177",
    });
  });
  it.each([
    "http://example.com",
    "https://user:password@example.com",
    "https://example.com/?token=x",
    "https://example.com/#secret",
  ])("rejects unsafe hub address %s", (address) => expect(() => parseHubTarget(address)).toThrow());
  it("normalizes node IDs without pretending an unavailable adapter exists", () => {
    const target = parseHubTarget("AB".repeat(32));
    expect(target).toEqual({ type: "p2p", peerAddr: "ab".repeat(32) });
    expect(() =>
      connectHub(target, {
        http: () => {
          throw new Error("HTTP must not be selected");
        },
      }),
    ).toThrow("no iroh hub adapter");
  });
});
