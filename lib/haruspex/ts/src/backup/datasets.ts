// the dataset registry: which datasets a bundle may hold, each one's cap and whether it is in the
// light bundle. apps register their own (`owner:name`), as with `ExtRegistry`.

import { CONTROL_DATASET, validControl } from "./control.js";

/** the plaintext datasets of a bundle, by name: what the stores hand to `build` and what `import` hands back. */
export type Datasets = Record<string, unknown>;

export interface DatasetSpec {
  dataset: string;
  owner: string;
  /** cap on the dataset's canonical json, in bytes. */
  max_bytes: number;
  light: boolean;
  validate(value: unknown): boolean;
}

const KIB = 1024;
const any = () => true;

// assumption (CHAT): as rust, the per-dataset caps are not in the plan; these fit inside the
// 1 MiB default bundle cap.
const STANDARD: readonly DatasetSpec[] = [
  { dataset: "identity", owner: "haruspex", max_bytes: 640 * KIB, light: true, validate: any },
  { dataset: "profile", owner: "haruspex", max_bytes: 16 * KIB, light: true, validate: any },
  { dataset: "settings", owner: "haruspex", max_bytes: 64 * KIB, light: true, validate: any },
  { dataset: "friends", owner: "haruspex", max_bytes: 512 * KIB, light: false, validate: any },
  { dataset: "groups", owner: "haruspex", max_bytes: 512 * KIB, light: false, validate: any },
  { dataset: "apps", owner: "haruspex", max_bytes: 64 * KIB, light: false, validate: any },
  { dataset: CONTROL_DATASET, owner: "haruspex", max_bytes: 16 * KIB, light: true, validate: validControl },
];

export class DatasetRegistry {
  private readonly specs = new Map<string, DatasetSpec>();

  /** identity, profile, settings, friends, groups, apps and the backup control record. */
  static standard(): DatasetRegistry {
    const registry = new DatasetRegistry();
    for (const spec of STANDARD) registry.specs.set(spec.dataset, spec);
    return registry;
  }

  /** throws when an app dataset is not named `owner:name` with its own owner, or is taken. */
  register(spec: DatasetSpec): void {
    const at = spec.dataset.indexOf(":");
    const owner = spec.dataset.slice(0, at);
    if (at <= 0 || owner !== spec.owner || at === spec.dataset.length - 1) {
      throw new TypeError(`invalid dataset name: ${spec.dataset}`);
    }
    if (this.specs.has(spec.dataset)) throw new Error(`dataset already registered: ${spec.dataset}`);
    this.specs.set(spec.dataset, spec);
  }

  get(dataset: string): DatasetSpec | undefined {
    return this.specs.get(dataset);
  }
}

/** the size policy: the cap on the serialized bundle and whether only light datasets go in. */
export interface SizePolicy {
  max_bundle_bytes: number;
  light: boolean;
}

export const DEFAULT_SIZE_POLICY: Readonly<SizePolicy> = Object.freeze({ max_bundle_bytes: 1024 * KIB, light: false });
