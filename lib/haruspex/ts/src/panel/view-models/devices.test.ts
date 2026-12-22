import { expect, it } from "vitest";
import { ed25519Signer } from "../../identity/ed25519.js";
import type { DeviceStatus } from "../../devices/ops.js";
import { DEVICE_RULES } from "../../devices/replay/index.js";
import { UnixMillisSchema } from "../../social/core/primitives.js";
import { deviceListEntries } from "./devices.js";

it("lists suspended devices with the conflict flag and drops removed ones", () => {
  const key = (n: number) => ed25519Signer(new Uint8Array(32).fill(n)).key;
  const statuses: DeviceStatus[] = ["active", "suspended", "removed"];
  const devices = statuses.map((status, n) => ({
    key: key(n + 1), status, label: n === 0 ? "laptop" : null, addedAt: UnixMillisSchema.parse(0),
    addedBy: null, removedAt: null, removedBy: null,
  }));
  expect(deviceListEntries({ identity: key(1), heads: [], rejected: [], degraded: [], rules: DEVICE_RULES, devices })).toEqual([
    { id: key(1), name: "laptop", lastSeen: null },
    { id: key(2), name: key(2), lastSeen: null, conflict: true },
  ]);
});
