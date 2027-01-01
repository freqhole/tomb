import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { decodeWithRegistry, encodeWithRegistry } from "../../../protocol/codec.js";
import { MUTUALS_KINDS } from "./mutuals.js";

type Json = Record<string, unknown>;
interface Case { readonly name: string; readonly input: Json; readonly items?: { readonly count: number; readonly first?: Json } }

const fixture = JSON.parse(readFileSync(new URL("../../../../../rust/fixtures/protocol/mutuals/messages.json", import.meta.url), "utf8")) as {
  ticket: Json; valid: Case[]; invalid: Case[]; unsupported: Case[];
};

function built({ input, items }: Case): Json {
  if (!items) return input;
  return {
    ...input,
    items: Array.from({ length: items.count }, (_, index) => index === 0 ? { ...fixture.ticket, ...items.first } : fixture.ticket),
  };
}

describe("the haruspex:mutuals kinds", () => {
  it("match the shared fixture", () => {
    for (const test of fixture.valid) {
      const input = built(test);
      const decoded = decodeWithRegistry(input, MUTUALS_KINDS);
      if (decoded.kind !== "message" || decoded.message.kind !== "core") throw new Error(test.name);
      expect(encodeWithRegistry(decoded.message, MUTUALS_KINDS), test.name).toEqual(input);
    }
    for (const test of fixture.invalid) {
      expect(() => decodeWithRegistry(built(test), MUTUALS_KINDS), test.name).toThrow();
    }
    for (const test of fixture.unsupported) {
      expect(decodeWithRegistry(built(test), MUTUALS_KINDS).kind, test.name).toBe("unsupported");
    }
  });
});
