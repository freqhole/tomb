import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decodeFriendzMessageTolerant, encodeFriendzMessageToJson } from "./codec.js";
import { decodeMessageWithGossip } from "./gossip.js";

const limits = JSON.parse(readFileSync(new URL(
  "../../../rust/fixtures/protocol/schema-parity/ext-limits.json",
  import.meta.url,
), "utf8")) as { oversizedStringLength: number; nestedDepth: number; unsafeInteger: number };

const wireCases = JSON.parse(readFileSync(new URL(
  "../../../rust/fixtures/protocol/schema-parity/wire-values.json",
  import.meta.url,
), "utf8")) as { name: string; input: unknown; rust: unknown; ts: unknown }[];

describe("shared wire value parity", () => {
  it.each(wireCases)("$name", ({ input, ts }) => {
    if (ts === null) {
      expect(() => decodeFriendzMessageTolerant(input)).toThrow();
      return;
    }
    const outcome = decodeFriendzMessageTolerant(input);
    if (outcome.kind !== "message") throw new Error("expected supported message");
    const encoded = encodeFriendzMessageToJson(outcome.message);
    expect(JSON.parse(JSON.stringify(encoded))).toEqual(ts);
  });

  it("preserves null and unknown gossip fields in the raw sidecar", () => {
    const entry = wireCases.find(({ name }) => name === "nested-null-options-with-unknown-sidecar");
    if (!entry) throw new Error("missing gossip sidecar fixture");
    const raw = JSON.stringify(entry.input);
    const result = decodeMessageWithGossip(new TextEncoder().encode(raw), []);
    expect(result.outcome.kind).toBe("message");
    expect(result.rawDigest).toEqual(entry.input);
    expect(JSON.stringify(entry.input)).toBe(raw);
  });
});

describe("profile wire extension bounds", () => {
  const bodies = [
    { type: "profile-response", username: "a", bio: "", avatarDataUrl: "" },
    { type: "friend-request", fromNodeId: "a", fromUsername: "a" },
    { type: "friend-accept", fromNodeId: "a", fromUsername: "a" },
    { type: "identity-update", nodeId: "a" },
    { type: "knock-request", knockId: "k", nodeId: "a", message: "", scope: { kind: "browse" } },
  ];

  it.each(bodies)("rejects oversized, deep and unsafe ext in $type", (body) => {
    let nested: unknown = "leaf";
    for (let i = 0; i < limits.nestedDepth; i++) nested = [nested];
    for (const ext of [
      { future: "x".repeat(limits.oversizedStringLength) },
      { future: nested },
      { future: limits.unsafeInteger },
    ]) {
      expect(() => decodeFriendzMessageTolerant({ ...body, ext })).toThrow();
    }
  });
});
