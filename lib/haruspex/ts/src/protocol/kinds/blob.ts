import type { KindDefinition } from "./types.js";

export const BLOB_KINDS = [
  { ty: "blob-seek", request: false, max_v: 1 },
  { ty: "blob-offer", request: false, max_v: 1 },
] as const satisfies readonly KindDefinition[];
