import type { KindDefinition } from "./types.js";

export const PROFILE_KINDS = [
  { ty: "profile-request", request: true, max_v: 1 },
  { ty: "profile-response", request: false, max_v: 1 },
] as const satisfies readonly KindDefinition[];

export const IDENTITY_KIND = [
  { ty: "identity-update", request: false, max_v: 1 },
] as const satisfies readonly KindDefinition[];
