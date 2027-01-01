import type { KindDefinition } from "./types.js";

export const GOSSIP_KINDS = [
  { ty: "gossip-digest", request: false, max_v: 1 },
] as const satisfies readonly KindDefinition[];
