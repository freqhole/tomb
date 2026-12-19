import type { KindDefinition } from "./types.js";

export const ACL_KINDS = [
  { ty: "acl-change", request: false, max_v: 1 },
] as const satisfies readonly KindDefinition[];
