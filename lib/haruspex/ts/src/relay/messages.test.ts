import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { decodeWithRegistry, encodeWithRegistry } from "../protocol/codec.js";
import { validateAdditionalKinds } from "../protocol/registry.js";
import { parseRelayTarget, relayHeaderAad } from "./id.js";
import { RELAY_ITEM_KINDS } from "./messages.js";

interface Case {
  readonly name: string;
  readonly input: Record<string, unknown>;
  readonly expect?: Record<string, unknown>;
  readonly payload_repeat_a?: number;
  readonly repeat_items?: number;
}

type Fixture = { valid: Case[]; invalid: Case[]; passthrough?: Case[]; reserved?: string[] };

const read = <T>(path: string) =>
  JSON.parse(readFileSync(new URL(`../../../rust/fixtures/${path}`, import.meta.url), "utf8")) as T;
const fixture = read<Fixture>("protocol/relay-items/messages.json");
const v2 = read<Fixture>("relay/v2/messages.json");
const targets = read<{ valid: string[]; invalid: string[]; normalized: { input: string; output: string }[] }>(
  "relay/v2/targets.json",
);
const headers = read<{ cases: { name: string; suite: string; kind: string; target: string; slot?: string; aad: string }[] }>(
  "relay/v2/header.json",
);

function expand(value: Record<string, unknown>, test: Case): Record<string, unknown> {
  const payload = test.payload_repeat_a === undefined ? undefined : "A".repeat(test.payload_repeat_a);
  const out: Record<string, unknown> = { ...value };
  if (payload !== undefined && "payload" in out) out.payload = payload;
  if (Array.isArray(out.items)) {
    const items = out.items as Record<string, unknown>[];
    const repeated = test.repeat_items === undefined ? items : Array.from({ length: test.repeat_items }, () => items[0]);
    out.items = repeated.map((item) => payload === undefined ? item : { ...item, payload });
  }
  return out;
}

describe("relay wire fixture", () => {
  it.each([...fixture.valid, ...v2.valid])("decodes and re-encodes $name", (test) => {
    const outcome = decodeWithRegistry(expand(test.input, test), RELAY_ITEM_KINDS);
    if (outcome.kind !== "message" || outcome.message.kind !== "core") throw new Error("expected a relay message");
    expect(encodeWithRegistry(outcome.message, RELAY_ITEM_KINDS)).toEqual(expand(test.expect ?? {}, test));
  });

  it.each([...fixture.invalid, ...v2.invalid])("rejects $name", (test) => {
    expect(() => decodeWithRegistry(expand(test.input, test), RELAY_ITEM_KINDS)).toThrow();
  });

  it.each(fixture.passthrough ?? [])("passes through $name", (test) => {
    expect(decodeWithRegistry(test.input, RELAY_ITEM_KINDS)).toEqual({
      kind: "message",
      message: { kind: "app-extension", messageType: test.input.type, payload: test.input },
    });
  });

  it("reserves the haruspex namespace for haruspex's own kinds", () => {
    validateAdditionalKinds(RELAY_ITEM_KINDS);
    for (const ty of fixture.reserved ?? []) {
      expect(() => validateAdditionalKinds([{ ...RELAY_ITEM_KINDS[0], ty }])).toThrow();
    }
  });

  it("reads a target as rust does", () => {
    for (const text of targets.valid) expect(parseRelayTarget(text)).toBe(text);
    for (const { input, output } of targets.normalized) expect(parseRelayTarget(input)).toBe(output);
    for (const text of targets.invalid) expect(parseRelayTarget(text)).toBeUndefined();
  });

  it.each(headers.cases)("authenticates the header of $name as rust does", ({ aad, ...header }) => {
    expect(new TextDecoder().decode(relayHeaderAad(header))).toBe(aad);
  });
});
