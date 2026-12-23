import { expect, it } from "vitest";
import { ed25519Signer } from "../../identity/ed25519.js";
import type { DeviceStatus } from "../../devices/ops.js";
import { UnixMillisSchema } from "../../social/core/primitives.js";
import { deviceListEntries } from "./devices.js";

it("lists suspended devices with the conflict flag and drops removed ones", () => {
  const key = (n: number) => ed25519Signer(new Uint8Array(32).fill(n)).key;
  const statuses: DeviceStatus[] = ["active", "suspended", "removed"];
  const devices = statuses.map((status, n) => ({
    key: key(n + 1), status, label: n === 0 ? "laptop" : null, addedAt: UnixMillisSchema.parse(0),
    addedBy: null, removedAt: null, removedBy: null,
  }));
  expect(deviceListEntries({ devices })).toEqual([
    { id: key(1), name: "laptop", lastSeen: null },
    { id: key(2), name: key(2), lastSeen: null, conflict: true },
  ]);
});

it("passes each device's synced activity to its row", () => {
  const device = (n: number) => ({
    key: ed25519Signer(new Uint8Array(32).fill(n)).key, status: "active" as const, label: null,
    addedAt: UnixMillisSchema.parse(0), addedBy: null, removedAt: null, removedBy: null,
  });
  const at = 1_700_000_000_000;
  const [laptop, phone] = deviceListEntries({ devices: [
    { ...device(1), lastActive: at, app: { name: "spume", version: "1.4.0" }, platform: "desktop" },
    { ...device(2), lastActive: null, app: null, platform: null },
  ] });
  expect(laptop).toMatchObject({
    lastActive: { label: "2023-11-14T22:13:20.000Z", dateTime: "2023-11-14T22:13:20.000Z" },
    app: { name: "spume", version: "1.4.0" },
  });
  expect(phone).not.toHaveProperty("lastActive");
  expect(phone).not.toHaveProperty("app");
});
