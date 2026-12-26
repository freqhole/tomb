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
  maxBytes?: number;
  maxDepth?: number;
}

export interface RecordLimits {
  maxBytes: number;
  maxDepth: number;
}

export const DEFAULT_RECORD_LIMITS: Readonly<RecordLimits> = Object.freeze({
  maxBytes: EXTRA_MAX_BYTES,
  maxDepth: EXTRA_MAX_DEPTH,
});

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

function withinBounds(
  value: unknown,
  target: "extra" | "ext",
  maxBytes: number,
  maxDepth: number,
  options?: WithExtraOptions,
): boolean {
  let size: { bytes: number; depth: number };
  try {
    size = measureJson(value);
  } catch {
    size = { bytes: Infinity, depth: 0 };
  }
  const reason = size.bytes > maxBytes ? "bytes" :
    size.depth > maxDepth ? "depth" : undefined;
  if (!reason) return true;
  options?.onDrop?.({ target, reason, ...size });
  return false;
}

export function withExtra<S extends z.ZodObject>(
  schema: S,
  options?: WithExtraOptions,
): z.ZodType<z.output<S>> {
  const maxBytes = options?.maxBytes === undefined ? EXTRA_MAX_BYTES : options.maxBytes;
  const maxDepth = options?.maxDepth === undefined ? EXTRA_MAX_DEPTH : options.maxDepth;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 ||
      !Number.isSafeInteger(maxDepth) || maxDepth < 0) {
    throw new RangeError("record limits must be nonnegative safe integers");
  }
  const rejectDrop = (options?.maxBytes !== undefined || options?.maxDepth !== undefined) &&
    options.onDrop === undefined;
  const known = new Set([...Object.keys(schema.shape), "ext"]);
  const loose = z.looseObject({ ...schema.shape, ext: z.unknown().optional() });
  return loose.transform((value, ctx) => {
    const extras: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (!known.has(key)) Object.defineProperty(extras, key, {
        value: value[key], enumerable: true, configurable: true,
      });
    }
    if (!withinBounds(extras, "extra", maxBytes, maxDepth, options)) {
      if (rejectDrop) {
        ctx.addIssue({ code: "custom", message: "extra exceeds record bounds" });
        return z.NEVER;
      }
      for (const key of Object.keys(extras)) delete value[key];
    }
    if (value.ext !== undefined && !isBag(value.ext) && options?.maxBytes !== undefined) {
      ctx.addIssue({ code: "custom", path: ["ext"], message: "ext must be an object" });
      return z.NEVER;
    }
    if (!isBag(value.ext) || !withinBounds(value.ext, "ext", maxBytes, maxDepth, options)) {
      if (isBag(value.ext) && rejectDrop) {
        ctx.addIssue({ code: "custom", path: ["ext"], message: "ext exceeds record bounds" });
        return z.NEVER;
      }
      value.ext = {};
    }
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
