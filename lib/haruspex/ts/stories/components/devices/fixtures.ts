import type { DeviceApprovalView, DeviceLinkView, DeviceListView, IdentityMoveView } from "@freqhole/haruspex/solid/ui";
import { people } from "../../_data/cast";

export const laptopPane = `${people.nancy.name} (laptop)`;
export const phonePane = `${people.nancy.name} (phone)`;
export const linkChallenge = { code: "731482", expires: "in 5 minutes" };

// this QR encodes only HX-DEMO:731482, not a key, address or live request.
const qr = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAK4AAACuAQMAAACVwqStAAAABlBMVEUAAAD///+l2Z/dAAAAAnRSTlP//8i138cAAAAJcEhZcwAACxIAAAsSAdLdfvwAAADOSURBVEiJ7ZbRDcMgDEQteQBGYnVGYgAk12dT0TZ8c/3AQgl5+TmdfSFi25KLL/7FgqrWq3bslIdx7xWbvBJxF4U6aHSldJwC/wGP0vg4mjZEbNPLozgHWffzfRRnZd9mkbCrg67oWLrFwrFtaJo168sqAsYTOgbDfM/DUrAcSGlwi4c1Zudt1We4T+M5uyFNV7gJeIY73ugSSMD5wXM2YjFxHozTp0bHmW+fZWNjhNsNK4/flpM4mhbh9pQ3Is5BljiiH5E6ijd18cVf9QIKXL65SpSyewAAAABJRU5ErkJggg==";
export const linkCode = { status: "code", ...linkChallenge, qr } satisfies DeviceLinkView;
export const approval = { device: "phone", status: "pending", ...linkChallenge } satisfies DeviceApprovalView;

export const devices = {
  currentId: "laptop",
  devices: [
    { id: "laptop", name: "laptop", lastSeen: null },
    { id: "phone", name: "phone", lastSeen: { label: "today at 2:14 pm", dateTime: "2026-12-21T14:14:00-05:00" } },
  ],
} satisfies DeviceListView;

export const moveSummary = {
  from: "nancy (fresh phone identity)",
  to: `${people.nancy.name} (existing identity)`,
  moves: ["friends recognize the move and follow the existing identity"],
  asksAdmin: ["record club player · viewer grant"],
} satisfies Omit<IdentityMoveView, "side" | "status">;
