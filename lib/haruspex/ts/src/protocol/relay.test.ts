import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  decodeFriendzMessageTolerant,
  encodeFriendzMessageToJson,
} from "./codec.js";
import { HARUSPEX_FEATURES, negotiate } from "./features.js";

const here = dirname(fileURLToPath(import.meta.url));
const relayDir = join(here, "..", "..", "..", "rust", "fixtures", "protocol", "relay");
const relayFiles = readdirSync(relayDir).filter((name) => name.endsWith(".json")).sort();

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function normalizeEmptyArrays(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeEmptyArrays);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, child]) => !Array.isArray(child) || child.length > 0)
      .map(([key, child]) => [key, normalizeEmptyArrays(child)]),
  );
}

describe("relay protocol fixtures", () => {
  it("holds exactly the six relay fixtures", () => {
    expect(relayFiles).toEqual([
      "gossip-digest-old-shape.json",
      "gossip-digest-relay.json",
      "hello-ok-no-relay.json",
      "hello-relay-higher-version.json",
      "hello-relay.json",
      "unknown-outcome-digest-entry.json",
    ]);
  });

  it.each(relayFiles)("matches relay fixture %s", (name: string) => {
    const fixture = readJson(join(relayDir, name)) as {
      input: Record<string, unknown>;
      expect: {
        kind: "core";
        message: Record<string, unknown>;
        droppedEntries?: number;
        agreedRelay?: number | null;
      };
    };

    const outcome = decodeFriendzMessageTolerant(fixture.input);
    expect(outcome.kind).toBe("message");
    if (outcome.kind !== "message") return;

    expect(outcome.message.kind).toBe(fixture.expect.kind);
    if (outcome.message.kind === "core") {
      expect(normalizeEmptyArrays(encodeFriendzMessageToJson(outcome.message))).toEqual(
        normalizeEmptyArrays(fixture.expect.message),
      );
      expect(outcome.message.message.type).toBe(fixture.expect.message.type);
    }
    expect(outcome.droppedEntries ?? 0).toBe(fixture.expect.droppedEntries ?? 0);

    if (fixture.expect.agreedRelay !== undefined) {
      const capabilities = outcome.message.kind === "core"
        ? outcome.message.message.type === "hello" || outcome.message.message.type === "hello-ok"
          ? outcome.message.message.capabilities
          : undefined
        : undefined;
      const features = capabilities?.features as Record<string, number> | undefined;
      const agreedRelay = negotiate(HARUSPEX_FEATURES, features).supports("relay") ?? null;
      expect(agreedRelay).toBe(fixture.expect.agreedRelay);
    }
  });

  it("does not add relay fields to the old digest shape", () => {
    const fixture = readJson(join(relayDir, "gossip-digest-old-shape.json")) as {
      input: Record<string, unknown>;
    };
    const outcome = decodeFriendzMessageTolerant(fixture.input);
    expect(outcome.kind).toBe("message");
    if (outcome.kind !== "message" || outcome.message.kind !== "core") return;
    expect("pendingFriendRequests" in outcome.message.message).toBe(false);
    expect("friendRequestOutcomes" in outcome.message.message).toBe(false);
  });
});
