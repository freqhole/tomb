import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

import type { DeviceOp, DeviceStatus } from "../../devices/ops.js";
import { DeviceHistoryTooLong, DeviceRulesTooNew, deriveDeviceSet, MAX_DEVICE_HISTORY } from "../../devices/replay/index.js";
import { createAddKey, createGenesis, createRemoveKey } from "../../devices/statement.js";
import { ed25519Signer } from "../../identity/ed25519.js";
import { IncomingFriendRequestSchema, incomingFriendRequestToWire } from "../core/decision.js";
import { UnixMillisSchema } from "../core/primitives.js";
import { statementBytes, verifyFriendOrigin, type SocialOriginBinding } from "./origin.js";

const fixture = JSON.parse(readFileSync(new URL("../../../../rust/fixtures/devices/authority.json", import.meta.url), "utf8")) as {
  seeds: Record<string, number>;
  cases: {
    name: string; signer: string; by?: string; device?: string; stored?: string[]; authority?: string[];
    repeatGenesis?: number; suite?: string; valid: boolean; proved?: number;
  }[];
};
const signer = (name: string) => ed25519Signer(new Uint8Array(32).fill(fixture.seeds[name]));
const genesis = signer("genesis");
const phone = signer("phone");
const now = UnixMillisSchema.parse(1);
const first = await createGenesis(genesis);
const added = await createAddKey(genesis.key, genesis, phone, [first.id], now);
const ops: Record<string, DeviceOp> = {
  genesis: first,
  phone: added,
  "bad-phone": { ...added, signature: { ...added.signature, value: "AA" } },
  "other-genesis": await createGenesis(signer("outsider")),
  "remove-phone": await createRemoveKey(genesis.key, genesis, phone.key, [added.id], now),
  "remove-genesis": await createRemoveKey(genesis.key, phone, genesis.key, [added.id], now),
};

it.each(fixture.cases)("$name", async (item) => {
  const binding: SocialOriginBinding = {
    kind: "incoming_friend_request",
    immediateSender: signer(item.device ?? "relay").key,
    target: signer("target").key,
    event: incomingFriendRequestToWire(IncomingFriendRequestSchema.parse({
      request_id: "authority", from: genesis.key, introduction: { name: "nancy" }, source: "direct",
    })),
  };
  const signed = await signer(item.signer).sign(statementBytes(binding));
  const result = await verifyFriendOrigin({
    ...signed, suite: item.suite ?? signed.suite, by: item.by ? signer(item.by).key : undefined,
  }, binding, {
    device: item.device ? signer(item.device).key : undefined,
    stored: item.stored?.map((id) => ops[id]),
    authority: item.repeatGenesis === undefined ? item.authority?.map((id) => ops[id]) : Array(item.repeatGenesis).fill(first),
  });
  expect(result !== null).toBe(item.valid);
  if (item.valid) expect(result?.proved).toHaveLength(item.proved ?? 0);
});

it("a suspended signer fails friend verification", async () => {
  const binding: SocialOriginBinding = {
    kind: "incoming_friend_request", immediateSender: phone.key, target: signer("target").key,
    event: incomingFriendRequestToWire(IncomingFriendRequestSchema.parse({
      request_id: "suspended", from: genesis.key, introduction: { name: "nancy" }, source: "direct",
    })),
  };
  const proof = { ...await phone.sign(statementBytes(binding)), by: phone.key };
  const verify = (status: DeviceStatus) => verifyFriendOrigin(proof, binding, {
    device: phone.key, authority: [first, added],
    derive: async (identity, history) => {
      const set = await deriveDeviceSet(identity, history);
      return { ...set, devices: set.devices.map((entry) => entry.key === phone.key ? { ...entry, status } : entry) };
    },
  });
  expect(await verify("active")).not.toBeNull();
  expect(await verify("suspended")).toBeNull();
  await expect(verifyFriendOrigin(proof, binding, {
    device: phone.key, authority: [first, added], derive: () => Promise.reject(new DeviceRulesTooNew(genesis.key, 2)),
  })).rejects.toBeInstanceOf(DeviceRulesTooNew);
  const stored = Array.from({ length: MAX_DEVICE_HISTORY + 1 }, (_, index) => ({ ...first, id: String(index) }));
  await expect(verifyFriendOrigin(proof, binding, { device: phone.key, stored }))
    .rejects.toBeInstanceOf(DeviceHistoryTooLong);
});
