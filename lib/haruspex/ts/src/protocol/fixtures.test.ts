// primary correctness test for ./protocol: every top-level rust fixture and
// every tolerant drift fixture is checked against the shared wire contract.

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  decodeFriendzMessage,
  decodeFriendzMessageTolerant,
  encodeFriendzMessageToJson,
} from "./codec.js";
import { buildUnsupportedReply } from "./tolerant.js";
import { MAX_V } from "./versions.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixturesDir = join(here, "..", "..", "..", "rust", "fixtures", "protocol");
const fixtureFiles = readdirSync(fixturesDir).filter((name) => name.endsWith(".json")).sort();
const driftDir = join(fixturesDir, "drift");
const driftFiles = readdirSync(driftDir).filter((name) => name.endsWith(".json")).sort();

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

describe("protocol fixture parity", () => {
  it("found the expected 23 top-level fixture files", () => {
    expect(fixtureFiles).toHaveLength(23);
    expect(fixtureFiles).toContain("hello-features.json");
  });

  it.each(fixtureFiles)("parses %s", (name: string) => {
    const raw = readJson(join(fixturesDir, name));
    expect(decodeFriendzMessage(raw)).toBeDefined();
  });

  it("routes the app-extension fixture through the passthrough", () => {
    const raw = readJson(join(fixturesDir, "app-extension-skein-canvas-invite.json"));
    const message = decodeFriendzMessage(raw);
    expect(message.kind).toBe("app-extension");
    if (message.kind === "app-extension") {
      expect(message.messageType).toBe("skein:canvas-invite");
      expect(message.payload).toEqual(raw);
    }
  });

  it.each(fixtureFiles.filter((name) => name !== "app-extension-skein-canvas-invite.json"))(
    "round-trips %s through decode -> encode",
    (name: string) => {
      const raw = readJson(join(fixturesDir, name));
      const message = decodeFriendzMessage(raw);
      expect(normalizeEmptyArrays(encodeFriendzMessageToJson(message))).toEqual(
        normalizeEmptyArrays(raw),
      );
    },
  );

  it.each(["profile-response-ext.json", "identity-update-ext.json"])(
    "preserves the complete extension in %s",
    (name: string) => {
      const raw = readJson(join(fixturesDir, name));
      expect(encodeFriendzMessageToJson(decodeFriendzMessage(raw))).toEqual(raw);
    },
  );

  it("checks max-v against all core message kinds in order", () => {
    expect(readJson(join(driftDir, "max-v.json"))).toEqual(MAX_V);
  });

  it("found the expected 20 drift fixture files", () => {
    expect(driftFiles).toHaveLength(20);
  });

  it.each(driftFiles.filter((name) => name !== "max-v.json"))(
    "matches drift case %s",
    (name: string) => {
      const fixture = readJson(join(driftDir, name)) as {
        input: unknown;
        expect: {
          kind: "core" | "app-extension" | "unsupported" | "error";
          message?: unknown;
          messageType?: string;
          reason?: string;
          v?: number;
          field?: string;
          droppedEntries?: number;
          reply?: "none" | "error";
          replyText?: string;
        };
      };

      if (fixture.expect.kind === "error") {
        expect(() => decodeFriendzMessageTolerant(fixture.input)).toThrow();
        return;
      }

      const outcome = decodeFriendzMessageTolerant(fixture.input);
      if (fixture.expect.kind === "unsupported") {
        expect(outcome).toEqual({
          kind: "unsupported",
          unsupported: {
            messageType: fixture.expect.messageType,
            reason: fixture.expect.reason,
            ...(fixture.expect.v === undefined ? {} : { v: fixture.expect.v }),
            ...(fixture.expect.field === undefined ? {} : { field: fixture.expect.field }),
          },
        });
        const reply =
          outcome.kind === "unsupported" ? buildUnsupportedReply(outcome.unsupported) : null;
        expect(reply === null ? "none" : "error").toBe(fixture.expect.reply);
        if (reply) expect(reply.message).toBe(fixture.expect.replyText);
        return;
      }

      expect(outcome.kind).toBe("message");
      if (outcome.kind === "message") {
        expect(outcome.message.kind).toBe(fixture.expect.kind);
        if (outcome.message.kind === "app-extension") {
          expect(outcome.message.messageType).toBe(fixture.expect.messageType);
        }
        if (fixture.expect.message !== undefined && outcome.message.kind === "core") {
          expect(normalizeEmptyArrays(outcome.message.message)).toEqual(
            normalizeEmptyArrays(fixture.expect.message),
          );
        }
        if (fixture.expect.droppedEntries !== undefined) {
          expect(outcome.droppedEntries).toBe(fixture.expect.droppedEntries);
        }
      }
    },
  );
});
