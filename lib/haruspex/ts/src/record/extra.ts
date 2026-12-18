import { z } from "zod";
import { canonicalJson } from "./canonical.js";

export const EXTRA_MAX_BYTES = 65536;
export const EXTRA_MAX_DEPTH = 8;

export interface ExtraDropReport {
  target: "extra" | "ext";
  reason: "bytes" | "depth";
  bytes: number;
  depth: number;
}

export interface WithExtraOptions {
  onDrop?: (report: ExtraDropReport) => void;
}

export interface ExtraCounter {
  onDrop: (report: ExtraDropReport) => void;
  readonly dropped: number;
  readonly reports: ExtraDropReport[];
}

export function createExtraCounter(): ExtraCounter {
  const reports: ExtraDropReport[] = [];
  return {
    onDrop: report => { reports.push(report); },
    get dropped() { return reports.length; },
    reports,
  };
}

export function measureJson(value: unknown): { bytes: number; depth: number } {
  const bytes = canonicalJson(value).byteLength;
  let depth = 0;
  const pending: Array<[unknown, number]> = [[value, 0]];
  while (pending.length) {
    const [current, parentDepth] = pending.pop()!;
    if (current !== null && typeof current === "object") {
      const currentDepth = parentDepth + 1;
      depth = Math.max(depth, currentDepth);
      for (const child of Object.values(current)) pending.push([child, currentDepth]);
    }
  }
  return { bytes, depth };
}

function isBag(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function withinBounds(value: unknown, target: "extra" | "ext", options?: WithExtraOptions): boolean {
  let size: { bytes: number; depth: number };
  try {
    size = measureJson(value);
  } catch {
    size = { bytes: Infinity, depth: 0 };
  }
  const reason = size.bytes > EXTRA_MAX_BYTES ? "bytes" :
    size.depth > EXTRA_MAX_DEPTH ? "depth" : undefined;
  if (!reason) return true;
  options?.onDrop?.({ target, reason, ...size });
  return false;
}

export function withExtra<S extends z.ZodObject>(
  schema: S,
  options?: WithExtraOptions,
): z.ZodType<z.output<S>> {
  const known = new Set([...Object.keys(schema.shape), "ext"]);
  const loose = z.looseObject({ ...schema.shape, ext: z.unknown().optional() });
  return loose.transform(value => {
    const extras: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (!known.has(key)) Object.defineProperty(extras, key, {
        value: value[key], enumerable: true, configurable: true,
      });
    }
    if (!withinBounds(extras, "extra", options)) {
      for (const key of Object.keys(extras)) delete value[key];
    }
    if (!isBag(value.ext) || !withinBounds(value.ext, "ext", options)) value.ext = {};
    // the loose object retains the original schema's known output.
    return value as z.output<S>;
  });
}

export function ext<T>(namespace: string, schema: z.ZodType<T>): (record: unknown) => T | undefined {
  return record => {
    try {
      if (!isBag(record) || !isBag(record.ext) ||
          !Object.hasOwn(record.ext, namespace)) return undefined;
      const parsed = schema.safeParse(record.ext[namespace]);
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  };
}
