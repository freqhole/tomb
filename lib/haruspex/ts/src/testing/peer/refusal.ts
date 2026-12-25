// a fixture step that expects a command to be refused names the failure as an object, e.g.
// `{ "reason": "limit_reached", "limit": "friends", "max": 2, "current": 2 }`; every field it names
// must match the result, so the typed fields are part of the contract both runners check.

export type Outcome = { readonly ok: true } | { readonly ok: false; readonly error: string };

export function isRefusal(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function matchRefusal(result: { readonly ok: boolean }, refused: Readonly<Record<string, unknown>>): Outcome {
  const got = result as Readonly<Record<string, unknown>>;
  return !result.ok && Object.entries(refused).every(([field, value]) => got[field] === value) ? { ok: true }
    : { ok: false, error: `expected refusal ${JSON.stringify(refused)}, got ${JSON.stringify(result)}` };
}
