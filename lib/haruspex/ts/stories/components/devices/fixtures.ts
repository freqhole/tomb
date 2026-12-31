import type { DeviceApprovalView, DeviceLinkView, IdentityFrozenView, IdentityMoveView, SecurityDeviceItem } from "@freqhole/haruspex/solid/ui";
import { people } from "../../_data/cast";

export const laptopPane = `${people.nancy.name} (laptop)`;
export const linkChallenge = { code: "731482", expires: "in 5 minutes" };
export const linkWords = ["parrot", "ocean", "garden", "bluebird"];

// this QR encodes only HX-DEMO:731482, not a key, address or live request.
const qr = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAK4AAACuAQMAAACVwqStAAAABlBMVEUAAAD///+l2Z/dAAAAAnRSTlP//8i138cAAAAJcEhZcwAACxIAAAsSAdLdfvwAAADOSURBVEiJ7ZbRDcMgDEQteQBGYnVGYgAk12dT0TZ8c/3AQgl5+TmdfSFi25KLL/7FgqrWq3bslIdx7xWbvBJxF4U6aHSldJwC/wGP0vg4mjZEbNPLozgHWffzfRRnZd9mkbCrg67oWLrFwrFtaJo168sqAsYTOgbDfM/DUrAcSGlwi4c1Zudt1We4T+M5uyFNV7gJeIY73ugSSMD5wXM2YjFxHozTp0bHmW+fZWNjhNsNK4/flpM4mhbh9pQ3Is5BljiiH5E6ijd18cVf9QIKXL65SpSyewAAAABJRU5ErkJggg==";
export const linkCode = { status: "code", ...linkChallenge, qr } satisfies DeviceLinkView;
export const approval = { device: "phone", status: "pending", ...linkChallenge } satisfies DeviceApprovalView;

// a rich sample: activity, apps, relay sightings, a conflict, and a removed key seen again.
export const securityDevices: SecurityDeviceItem[] = [
  {
    id: "laptop", name: "nancy laptop", kind: "this-device", current: true,
    lastActive: { label: "just now", dateTime: "2026-12-22T11:59:00-05:00" }, app: { name: "freqhole", version: "0.3.32" },
    appLabel: { name: "haruspex", host: "example.com:5173" },
  },
  {
    id: "phone", name: "nancy phone", kind: "phone",
    lastActive: { label: "today at 11:50 am", dateTime: "2026-12-22T11:50:00-05:00" }, app: { name: "skein", version: "0.2.0" },
    appLabel: { name: "net.freqhole.necropolis" },
    seenBy: [
      { label: "record club relay", dateTime: "2026-12-22T11:51:00-05:00" },
      { label: "home relay", dateTime: "2026-12-22T11:50:00-05:00" },
      { label: "studio relay", dateTime: "2026-12-22T11:49:00-05:00" },
      { label: "garden relay", dateTime: "2026-12-22T11:48:00-05:00" },
    ],
  },
  { id: "tablet", name: "nancy tablet", icon: "tablet", conflict: true, lastSeen: { label: "yesterday", dateTime: "2026-12-21T14:14:00-05:00" } },
  { id: "key", name: "security key", kind: "security-key", active: true },
];

export const removedSecurityDevices: SecurityDeviceItem[] = [{
  id: "old-phone", name: "old phone", afterRemoval: true,
  seenBy: [{ label: "home relay", dateTime: "2026-12-22T11:55:00-05:00" }],
}];

export const frozenIdentity = {
  removals: [
    { who: "nancy (laptop)", target: "nancy (phone)", when: "today at 11:50 am" },
    { who: "nancy (phone)", target: "nancy (laptop)", when: "today at 11:50 am" },
  ],
} satisfies IdentityFrozenView;

export const moveSummary = {
  from: "nancy (fresh phone identity)",
  to: `${people.nancy.name} (existing identity)`,
  moves: ["friends recognize the move and follow the existing identity"],
  asksAdmin: ["record club player · viewer grant"],
} satisfies Omit<IdentityMoveView, "side" | "status">;
