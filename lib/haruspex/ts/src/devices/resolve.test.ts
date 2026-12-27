import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { ed25519Signer } from "../identity/ed25519.js";
import { UnixMillisSchema } from "../social/core/primitives.js";
import type { DeviceSet, DeviceStatus } from "./ops.js";
import { DEVICE_RULES } from "./replay/index.js";
import { resolveSender } from "./resolve.js";

const fixture = JSON.parse(readFileSync(new URL("../../../rust/fixtures/devices/resolve-sender.json", import.meta.url), "utf8")) as {
  keys: Record<string, number>;
  sets: Record<string, Record<string, DeviceStatus>>;
  cases: { device: string; own?: string; friends?: string[]; expected: string }[];
};
const key = (name: string) => ed25519Signer(new Uint8Array(32).fill(fixture.keys[name])).key;
const set = (name: string): DeviceSet => ({
  identity: key(name.replace(/^suspended-/u, "")), heads: [], rejected: [], degraded: [], rules: DEVICE_RULES, retired: false,
  devices: Object.entries(fixture.sets[name]).map(([device, status]) => ({
    key: key(device), status, label: null, addedAt: UnixMillisSchema.parse(0),
    addedBy: null, removedAt: null, removedBy: null,
  })),
});

it.each(fixture.cases)("resolves $device with $friends to $expected", ({ device, own, friends, expected }) => {
  const result = resolveSender(key(device), key("own"), set(own ?? "own"), (friends ?? []).map(set));
  const [kind, identity] = expected.split(":");
  expect(result).toEqual(identity ? { kind, identity: key(identity) } : { kind });
});
