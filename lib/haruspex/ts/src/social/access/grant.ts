import { DEFAULT_RECORD_LIMITS, measureJson, type RecordLimits } from "../../record/extra.js";
import { createExtRegistry, type ExtRegistry } from "../../record/ext_registry.js";
import type { Enveloped, RecordBodySpec } from "../../record/types.js";
import { AppGrantBodySchema } from "../codegen/schema.js";
import { isRecord, validGrantFields, validTime } from "./rules.js";
import type { AppGrantBody } from "./scope.js";

const bodyFields = ["app", "scopes", "granted_at", "expires_at"];
const reservedFields = ["id", "rev", "updated_at", "deleted_at", "v", "ext", "extra"];
const knownFields = new Set([...bodyFields, ...reservedFields]);

export type AppGrantRecord = Enveloped<AppGrantBody> & Readonly<Record<string, unknown>>;

function boundedBag(value: unknown, limits: RecordLimits): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  try {
    const size = measureJson(value);
    return size.bytes <= limits.maxBytes && size.depth <= limits.maxDepth;
  } catch {
    return false;
  }
}

function unknownFields(value: Record<string, unknown>, known: ReadonlySet<string>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!known.has(key)) Object.defineProperty(result, key, {
      value: item, enumerable: true, configurable: true, writable: true,
    });
  }
  return result;
}

function validateBody(value: unknown, limits: RecordLimits): asserts value is AppGrantBody {
  if (!isRecord(value) || !AppGrantBodySchema.safeParse(value).success || !validGrantFields(value) ||
      reservedFields.some((key) => Object.hasOwn(value, key)) ||
      !boundedBag(unknownFields(value, new Set(bodyFields)), limits)) {
    throw new Error("invalid app grant body");
  }
}

export const appGrantBodySpec: RecordBodySpec<AppGrantBody> = {
  kind: "social.app_grant",
  version: 1,
  validate(body) {
    validateBody(body, DEFAULT_RECORD_LIMITS);
  },
  index: (body) => [["app", body.app]],
};

/** parses one portable grant record without discarding unknown fields. */
export function appGrantRecordFromWire(
  value: unknown,
  registry: Pick<ExtRegistry, "validate"> = createExtRegistry(),
  limits: RecordLimits = DEFAULT_RECORD_LIMITS,
): AppGrantRecord {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id ||
      !validTime(value.rev) || !validTime(value.updated_at) ||
      (Object.hasOwn(value, "deleted_at") && value.deleted_at !== null && !validTime(value.deleted_at)) ||
      !validTime(value.v) || value.v < 1 || value.v > 0xffff_ffff ||
      !Number.isSafeInteger(limits.maxBytes) || limits.maxBytes < 0 ||
      !Number.isSafeInteger(limits.maxDepth) || limits.maxDepth < 0 ||
      registry == null || typeof registry.validate !== "function") {
    throw new Error("invalid app grant envelope");
  }
  const ext = Object.hasOwn(value, "ext") ? value.ext : {};
  const extra = Object.hasOwn(value, "extra") ? value.extra : {};
  if (!boundedBag(ext, limits) || !boundedBag(extra, limits)) {
    throw new Error("invalid app grant extension data");
  }
  const body: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!reservedFields.includes(key)) Object.defineProperty(body, key, {
      value: item, enumerable: true, configurable: true, writable: true,
    });
  }
  validateBody(body, limits);
  registry.validate(appGrantBodySpec.kind, ext, limits);
  return { ...value, deleted_at: value.deleted_at ?? null, ext, extra } as AppGrantRecord;
}

/** extracts only supported, live grants from latest records supplied by storage. */
export function grantsFromRecords(
  records: readonly unknown[],
  registry: Pick<ExtRegistry, "validate"> = createExtRegistry(),
  limits: RecordLimits = DEFAULT_RECORD_LIMITS,
): AppGrantBody[] {
  if (!Array.isArray(records)) throw new Error("invalid app grant records");
  const ids = new Set<string>();
  const grants: AppGrantBody[] = [];
  for (const value of records) {
    const record = appGrantRecordFromWire(value, registry, limits);
    if (record.v !== appGrantBodySpec.version) throw new Error("unsupported app grant version");
    if (ids.has(record.id)) throw new Error("duplicate app grant record id");
    ids.add(record.id);
    if (record.deleted_at !== null) continue;
    if (Object.keys(unknownFields(record, knownFields)).length > 0) {
      throw new Error("app grant contains unknown authorization fields");
    }
    grants.push({
      app: record.app,
      scopes: record.scopes.map((entry) => ({ scope: { ...entry.scope }, verb: entry.verb })),
      granted_at: record.granted_at,
      expires_at: record.expires_at,
    });
  }
  return grants;
}
