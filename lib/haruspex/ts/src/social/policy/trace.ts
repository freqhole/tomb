import { cloneJson } from "./json.js";
import type { JsonValue, PolicyTrace } from "./types.js";

export function addTrace(
  trace: PolicyTrace,
  field: string,
  userRuleIndex: number | null,
  appBound: string,
  effectiveValue: JsonValue,
): void {
  if (trace.some((entry) =>
    entry.field === field &&
    entry.userRuleIndex === userRuleIndex &&
    entry.appBound === appBound
  )) return;
  trace.push({
    field,
    userRuleIndex,
    appBound,
    effectiveValue: cloneJson(effectiveValue),
  });
}
