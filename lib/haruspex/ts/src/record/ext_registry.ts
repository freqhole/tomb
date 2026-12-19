import { measureJson, type RecordLimits } from "./extra.js";
import { PRESENTATION_SPEC } from "./presentation.js";

export interface ExtSpec {
  namespace: string;
  owner: string;
  version: number;
  carriageKinds: readonly string[];
  maxBytes: number;
  validateV1(value: unknown): boolean;
}

export class ExtRegistry {
  private readonly specs = new Map<string, ExtSpec>();

  register(spec: ExtSpec): void {
    if (!spec.namespace || !spec.owner || !Number.isSafeInteger(spec.version) || spec.version < 1 ||
        !Number.isSafeInteger(spec.maxBytes) || spec.maxBytes < 0 ||
        spec.carriageKinds.length === 0 || spec.carriageKinds.some(kind => !kind)) {
      throw new TypeError("invalid extension specification");
    }
    if (this.specs.has(spec.namespace)) {
      throw new Error(`extension namespace already registered: ${spec.namespace}`);
    }
    this.specs.set(spec.namespace, spec);
  }

  get(namespace: string): ExtSpec | undefined {
    return this.specs.get(namespace);
  }

  namespaces(): readonly string[] {
    return [...this.specs.keys()].sort();
  }

  validate(
    kind: string,
    ext: Record<string, unknown>,
    limits: RecordLimits,
  ): void {
    for (const [namespace, value] of Object.entries(ext)) {
      const spec = this.specs.get(namespace);
      if (!spec) continue;
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`invalid extension namespace: ${namespace}`);
      }
      const version = (value as Record<string, unknown>).v;
      if (!Number.isSafeInteger(version) || (version as number) < 1) {
        throw new Error(`invalid extension version: ${namespace}`);
      }
      if ((version as number) > spec.version) continue;
      if ((version as number) !== spec.version) {
        throw new Error(`unsupported extension version: ${namespace}`);
      }
      if (!spec.carriageKinds.includes(kind)) {
        throw new Error(`extension cannot be carried by record kind: ${namespace}`);
      }
      const size = measureJson(value);
      if (size.bytes > Math.min(limits.maxBytes, spec.maxBytes) || size.depth > limits.maxDepth) {
        throw new Error(`extension exceeds limits: ${namespace}`);
      }
      if (!spec.validateV1(value)) {
        throw new Error(`invalid extension value: ${namespace}`);
      }
    }
  }
}

export function createExtRegistry(): ExtRegistry {
  const registry = new ExtRegistry();
  registry.register(PRESENTATION_SPEC);
  return registry;
}
