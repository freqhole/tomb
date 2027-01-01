import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { PeerKey } from "../../identity/index.js";
import { decodeWithRegistry, encodeWithRegistry } from "../../protocol/codec.js";
import { validateAdditionalKinds } from "../../protocol/registry.js";
import type { UnixMillis } from "../../social/core/primitives.js";
import { linkCode } from "./code.js";
import {
  stepExistingDevice, stepNewDevice, type ExistingDeviceState, type LinkEffect, type LinkEvent, type NewDeviceState,
} from "./machine.js";
import { LINK_KINDS, type LinkMessage } from "./messages.js";
import { LINK_WORDS } from "./words.js";

const read = (path: string) => JSON.parse(readFileSync(new URL(`../../../../rust/fixtures/${path}`, import.meta.url), "utf8"));

interface Case {
  readonly name: string;
  readonly input: Record<string, unknown>;
  readonly expect?: Record<string, unknown>;
}

describe("link code fixture", () => {
  const fixture = read("devices/link/code.json") as {
    words: string[]; vectors: { nonce: string; existing: PeerKey; key: PeerKey; words: string[] }[];
  };

  it("carries the same word list", () => {
    expect(LINK_WORDS).toEqual(fixture.words);
    expect(new Set(LINK_WORDS).size).toBe(256);
  });

  it.each(fixture.vectors)("gives the same words for $nonce", ({ nonce, existing, key, words }) => {
    expect(linkCode(nonce, existing, key)).toEqual(words);
  });
});

describe("link wire fixture", () => {
  const fixture = read("protocol/link/messages.json") as {
    valid: Case[]; invalid: Case[]; future: Case[]; passthrough: Case[]; reserved: string[];
  };

  it.each(fixture.valid)("decodes and re-encodes $name", (test) => {
    const outcome = decodeWithRegistry(test.input, LINK_KINDS);
    if (outcome.kind !== "message" || outcome.message.kind !== "core") throw new Error("expected a link message");
    expect(encodeWithRegistry(outcome.message, LINK_KINDS)).toEqual(test.expect);
  });

  it.each(fixture.invalid)("rejects $name", (test) => {
    expect(() => decodeWithRegistry(test.input, LINK_KINDS)).toThrow();
  });

  it.each(fixture.future)("reads $name as unsupported", (test) => {
    expect(decodeWithRegistry(test.input, LINK_KINDS)).toMatchObject({ kind: "unsupported", unsupported: { reason: "version" } });
  });

  it.each(fixture.passthrough)("passes through $name", (test) => {
    expect(decodeWithRegistry(test.input, LINK_KINDS)).toEqual({
      kind: "message",
      message: { kind: "app-extension", messageType: test.input.type, payload: test.input },
    });
  });

  it("reserves the haruspex namespace for haruspex's own kinds", () => {
    validateAdditionalKinds(LINK_KINDS);
    for (const ty of fixture.reserved) {
      expect(() => validateAdditionalKinds([{ ...LINK_KINDS[0]!, ty }])).toThrow();
    }
  });
});

interface Row {
  readonly name: string;
  readonly side: "new" | "existing";
  readonly state: Record<string, unknown>;
  readonly event: Record<string, unknown>;
  readonly now: number;
  readonly expect: { readonly state: Record<string, unknown>; readonly effects: readonly string[] };
}

const effectName = (effect: LinkEffect) =>
  effect.kind === "send" ? `send:${effect.message.type.replace("haruspex:", "")}`
  : effect.kind === "refuse" ? `refuse:${effect.reason}`
  : effect.kind;

describe("link transition table", () => {
  const fixture = read("devices/link/machine.json") as { keys: Record<string, string>; offer: unknown; rows: Row[] };
  const resolve = (value: unknown): unknown =>
    typeof value === "string" ? fixture.keys[value] ?? value
    : Array.isArray(value) ? value.map(resolve)
    : value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolve(v)]))
    : value;

  function event(raw: Record<string, unknown>): LinkEvent {
    if (raw.kind !== "message") return raw as unknown as LinkEvent;
    const outcome = decodeWithRegistry(raw.message, LINK_KINDS);
    if (outcome.kind !== "message" || outcome.message.kind !== "core") throw new Error("expected a link message");
    return { kind: "message", from: raw.from as PeerKey, message: outcome.message.message as LinkMessage };
  }

  it.each(fixture.rows)("$name", (row) => {
    const state = { offer: resolve(fixture.offer), ...(resolve(row.state) as object) };
    const input = event(resolve(row.event) as Record<string, unknown>);
    const now = row.now as UnixMillis;
    const { state: next, effects } = row.side === "new"
      ? stepNewDevice(state as NewDeviceState, input, now)
      : stepExistingDevice(state as ExistingDeviceState, input, now);
    for (const [field, value] of Object.entries(resolve(row.expect.state) as object)) {
      expect((next as unknown as Record<string, unknown>)[field], field).toEqual(value ?? undefined);
    }
    expect(effects.map(effectName)).toEqual(row.expect.effects);
  });
});
