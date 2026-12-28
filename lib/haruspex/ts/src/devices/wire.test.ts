import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

import { decodeWithRegistry, encodeWithRegistry } from "../protocol/codec.js";
import { DEVICE_OPS_KINDS } from "./messages.js";
import { peerKeyText } from "./schema.js";

const fixture = JSON.parse(readFileSync(new URL("../../../rust/fixtures/protocol/devices/wire.json", import.meta.url), "utf8"));
const { identity, signature, op, extra, friendTypes, authorityMax, deviceOpsMax } = fixture;

function roundTrip(value: unknown) {
  const decoded = decodeWithRegistry(value, DEVICE_OPS_KINDS);
  if (decoded.kind !== "message") throw new Error("expected a supported message");
  return encodeWithRegistry(decoded.message, DEVICE_OPS_KINDS);
}

it("requires canonical peer keys on the wire", () => {
  expect(peerKeyText.safeParse(identity).success).toBe(true);
  expect(peerKeyText.safeParse(identity.slice("ed25519-v1:".length)).success).toBe(false);
  expect(peerKeyText.safeParse(identity.toUpperCase()).success).toBe(false);
});

it.each<string>(friendTypes)("%s carries bounded device authority and ignores unknown signature wrappers", (type) => {
  const card = type === "friend-reject" ? {} : { fromUsername: "nancy" };
  const message = {
    type, v: 1, fromNodeId: identity, ...card, signature: { ...signature, by: identity },
    authority: Array.from({ length: authorityMax }, () => op),
  };
  expect(roundTrip({ ...message, ...extra, signature: { ...message.signature, ...extra } })).toEqual(message);
  expect(() => roundTrip({ ...message, authority: [...message.authority, op] })).toThrow();
  expect(() => roundTrip({ ...message, signature: { ...message.signature, by: null } })).toThrow();
  expect(() => roundTrip({ ...message, signature: { ...message.signature, suite: "s".repeat(33) } })).toThrow();
  expect(() => roundTrip({ ...message, signature: { ...message.signature, value: "é".repeat(8193) } })).toThrow();
});

it("registers bounded device-ops v1 and ignores unknown fields", () => {
  const message = { type: "haruspex:device-ops", v: 1, identity, ops: Array.from({ length: deviceOpsMax }, () => op) };
  expect(roundTrip({ ...message, ...extra })).toEqual(message);
  expect(() => roundTrip({ ...message, ops: [...message.ops, op] })).toThrow();
  expect(decodeWithRegistry({ ...message, v: 2 }, DEVICE_OPS_KINDS).kind).toBe("unsupported");
  expect(decodeWithRegistry(message, [])).toMatchObject({ message: { kind: "app-extension" } });
});
