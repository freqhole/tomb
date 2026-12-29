import type { KindDefinition } from "./types.js";

export const KNOCK_KINDS = [
  { ty: "knock-request", request: true, max_v: 1 },
  { ty: "knock-ack", request: false, max_v: 1 },
  { ty: "knock-outcome", request: false, max_v: 1 },
  { ty: "invite-request", request: true, max_v: 1 },
  { ty: "invite-reply", request: false, max_v: 1 },
] as const satisfies readonly KindDefinition[];
