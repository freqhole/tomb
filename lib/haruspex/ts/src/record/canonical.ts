export class CanonicalJsonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CanonicalJsonError";
  }
}

function serialize(value: unknown, ancestors: Set<object>): string {
  if (typeof value === "string") {
    if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)) {
      throw new CanonicalJsonError("invalid Unicode");
    }
    return JSON.stringify(value);
  }
  if (value === null || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new CanonicalJsonError("non-finite number");
    return JSON.stringify(value);
  }
  if (typeof value !== "object") throw new CanonicalJsonError("value is not JSON");
  if (ancestors.has(value)) throw new CanonicalJsonError("cyclic value");
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) {
    throw new CanonicalJsonError("object is not plain");
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const entries: string[] = [];
      for (let i = 0; i < value.length; i++) {
        entries.push(serialize(value[i], ancestors));
      }
      return `[${entries.join(",")}]`;
    }
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map(
      key => `${serialize(key, ancestors)}:${serialize(object[key], ancestors)}`,
    ).join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}

export function canonicalJson(value: unknown): Uint8Array {
  try {
    return new TextEncoder().encode(serialize(value, new Set()));
  } catch (error) {
    if (error instanceof CanonicalJsonError) throw error;
    throw new CanonicalJsonError("value is not JSON");
  }
}
