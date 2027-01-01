export type GrantLifetime =
  | { kind: "never" }
  | { kind: "until"; at: string }
  | { kind: "inactive"; days: number };
