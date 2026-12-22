import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { ed25519Signer } from "../identity/ed25519.js";
import { UnixMillisSchema } from "../social/core/primitives.js";
import type { DeviceSet, DeviceStatus } from "./ops.js";
import { DEVICE_RULES } from "./replay.js";
import { resolveSender } from "./resolve.js";

const fixture = JSON.parse(readFileSync(new URL("../../../rust/fixtures/devices/resolve-sender.json", import.meta.url), "utf8")) as {
  keys: Record<string, number>;
  sets: Record<string, Record<string, DeviceStatus>>;
  cases: { device: string; friends?: string[]; expected: string }[];
};
const key = (name: string) => ed25519Signer(new Uint8Array(32).fill(fixture.keys[name])).key;
const set = (name: string): DeviceSet => ({
  identity: key(name), heads: [], rejected: [], rules: DEVICE_RULES,
  devices: Object.entries(fixture.sets[name]).map(([device, status]) => ({
    key: key(device), status, label: null, addedAt: UnixMillisSchema.parse(0),
    addedBy: null, removedAt: null, removedBy: null,
  })),
});

it.each(fixture.cases)("resolves $device with $friends to $expected", ({ device, friends, expected }) => {
  const result = resolveSender(key(device), key("own"), set("own"), (friends ?? []).map(set));
  const [kind, identity] = expected.split(":");
  expect(result).toEqual(identity ? { kind, identity: key(identity) } : { kind });
});

it("treats a suspended device as neither a sibling nor a friend", () => {
  const suspend = (name: string, device: string): DeviceSet => {
    const held = set(name);
    return { ...held, devices: held.devices.map((entry) => entry.key === key(device) ? { ...entry, status: "suspended" } : entry) };
  };
  expect(resolveSender(key("sibling"), key("own"), suspend("own", "sibling"), []))
    .toEqual({ kind: "suspended", identity: key("own") });
  expect(resolveSender(key("phone"), key("own"), set("own"), [suspend("friend", "phone")]))
    .toEqual({ kind: "suspended", identity: key("friend") });
});
