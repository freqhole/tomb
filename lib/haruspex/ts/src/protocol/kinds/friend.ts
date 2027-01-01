import type { KindDefinition } from "./types.js";

export const FRIEND_KINDS = [
  { ty: "friend-request", request: true, max_v: 1 },
  { ty: "friend-accept", request: false, max_v: 1 },
  { ty: "friend-accept-ack", request: false, max_v: 1 },
  { ty: "friend-reject", request: false, max_v: 1 },
  { ty: "friend-remove", request: false, max_v: 1 },
] as const satisfies readonly KindDefinition[];
