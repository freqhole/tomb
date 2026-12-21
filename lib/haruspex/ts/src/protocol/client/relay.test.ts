import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import {
  decodeFriendzMessageTolerant,
  encodeFriendzMessageToJson,
} from "../codec.js";
import { HARUSPEX_FEATURES, INBOX_FEATURE, negotiate, NO_FEATURES } from "../features.js";
import {
  dispatchRelayPayload,
  INBOX_ITEM_KIND,
  INBOX_NAMESPACE,
  type RelayKindEntry,
} from "./relay.js";

const here = dirname(fileURLToPath(import.meta.url));
const relayDir = join(here, "..", "..", "..", "..", "rust", "fixtures", "protocol", "relay");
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

  describe("namespaced relay payload dispatch", () => {
    it("only calls the inbox handler for the exact kind and negotiated version", () => {
      const bytes = new Uint8Array([0, 127, 255]);
      const agreed = negotiate({ inbox: 1 }, { inbox: 3 });
      const handler = vi.fn((entry: RelayKindEntry, payload: Uint8Array) =>
        ({ kind: entry.kind, size: payload.length }));
      expect(dispatchRelayPayload(INBOX_NAMESPACE, INBOX_ITEM_KIND, bytes, agreed, handler))
        .toEqual({ kind: "handled", value: { kind: INBOX_ITEM_KIND, size: 3 } });
      expect(handler).toHaveBeenCalledOnce();

      for (const [namespace, kind, features] of [
        [null, INBOX_ITEM_KIND, agreed],
        [undefined, INBOX_ITEM_KIND, agreed],
        ["other", INBOX_ITEM_KIND, agreed],
        [INBOX_NAMESPACE, "haruspex:future", agreed],
        [INBOX_NAMESPACE, INBOX_ITEM_KIND, NO_FEATURES],
        [INBOX_NAMESPACE, INBOX_ITEM_KIND, negotiate({ inbox: 2 }, { inbox: 2 })],
      ] as const) {
        const result = dispatchRelayPayload(namespace, kind, bytes, features, handler);
        expect(result.kind).toBe("opaque");
        if (result.kind === "opaque") expect(result.payload).toBe(bytes);
      }
      expect(handler).toHaveBeenCalledOnce();
      expect(HARUSPEX_FEATURES).not.toHaveProperty(INBOX_FEATURE);
    });

    it("propagates payload validation errors instead of forwarding malformed data", () => {
      const agreed = negotiate({ inbox: 1 }, { inbox: 1 });
      expect(() => dispatchRelayPayload(
        INBOX_NAMESPACE,
        INBOX_ITEM_KIND,
        new TextEncoder().encode("not json"),
        agreed,
        (_entry, payload) => JSON.parse(new TextDecoder().decode(payload)),
      )).toThrow();
    });

    it("keeps the existing namespaced Friendz passthrough unchanged", () => {
      const raw = { type: INBOX_ITEM_KIND, future: { nested: [] } };
      expect(decodeFriendzMessageTolerant(raw)).toEqual({
        kind: "message",
        message: { kind: "app-extension", messageType: INBOX_ITEM_KIND, payload: raw },
      });
    });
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
