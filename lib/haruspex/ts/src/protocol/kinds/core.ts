import type { KindDefinition } from "./types.js";

export const CORE_KINDS = [
  { ty: "heartbeat", request: false, max_v: 1 },
  { ty: "offline-announcement", request: false, max_v: 1 },
  { ty: "hello", request: true, max_v: 1 },
  { ty: "hello-ok", request: false, max_v: 1 },
] as const satisfies readonly KindDefinition[];

export const ERROR_KIND = [
  { ty: "error", request: false, max_v: 1 },
] as const satisfies readonly KindDefinition[];
