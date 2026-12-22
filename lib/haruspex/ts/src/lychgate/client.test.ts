import { describe, expect, it } from "vitest";
import { connectLychgate, parseLychgateTarget } from "./client.js";

describe("lychgate targets", () => {
  it("canonicalizes HTTPS and permits loopback development HTTP", () => {
    expect(parseLychgateTarget("https://EXAMPLE.com:443/hub/")).toEqual({
      type: "http",
      url: "https://example.com/hub",
    });
    expect(parseLychgateTarget("http://localhost:4177/")).toEqual({
      type: "http",
      url: "http://localhost:4177",
    });
  });
  it.each([
    "http://example.com",
    "https://user:password@example.com",
    "https://example.com/?token=x",
    "https://example.com/#secret",
  ])("rejects unsafe lychgate address %s", (address) => expect(() => parseLychgateTarget(address)).toThrow());
  it("normalizes node IDs without pretending an unavailable adapter exists", () => {
    const target = parseLychgateTarget("AB".repeat(32));
    expect(target).toEqual({ type: "p2p", peerAddr: "ab".repeat(32) });
    expect(() =>
      connectLychgate(target, {
        http: () => {
          throw new Error("HTTP must not be selected");
        },
      }),
    ).toThrow("no iroh lychgate adapter");
  });
});
