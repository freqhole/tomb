// `build`: plaintext datasets in, serialized bundle bytes out (pure; randomness injected).

import { base64url } from "../identity/foundation/base64url.js";
import { canonicalJson } from "../record/canonical.js";
import {
  AES_GCM, BackupError, BUNDLE_V, seal, suite, tuple, uuidFrom, type BackupRng, type EncryptedBundle,
  type EncryptedRecord, type KeySlot,
} from "./bundle.js";
import type { DatasetRegistry, Datasets, SizePolicy } from "./datasets.js";

const RECORD_AAD = "haruspex-bundle-record";

/** one bundle's inputs: the stores' datasets, the current dataset key and its slots. */
export interface BuildInput {
  identity_id: string;
  /** unix milliseconds. */
  created_at: number;
  generation: number;
  key: Uint8Array<ArrayBuffer>;
  slots: readonly KeySlot[];
  datasets: Datasets;
}

export const recordAad = (bundleId: string, record: Pick<EncryptedRecord, "dataset" | "record_id" | "generation">) =>
  tuple([RECORD_AAD, String(BUNDLE_V), bundleId, record.dataset, record.record_id, String(record.generation)]);

/** utf-8 byte order (rust's `BTreeMap<String, _>`), which is code point order. */
function byBytes(a: string, b: string): number {
  const [x, y] = [[...a], [...b]];
  for (let at = 0; at < Math.min(x.length, y.length); at++) {
    const diff = x[at].codePointAt(0)! - y[at].codePointAt(0)!;
    if (diff !== 0) return diff;
  }
  return x.length - y.length;
}

/**
 * encrypts one record per dataset (the record id is the dataset name) and serializes the bundle as
 * canonical json. draws the bundle id (16 bytes, a v4 uuid), then one 12-byte nonce per dataset in
 * name order. a light policy leaves out the datasets not marked light.
 */
export async function build(
  input: BuildInput, registry: DatasetRegistry, policy: SizePolicy, rng: BackupRng,
): Promise<Uint8Array<ArrayBuffer>> {
  const plain: Array<[string, Uint8Array<ArrayBuffer>]> = [];
  for (const dataset of Object.keys(input.datasets).sort(byBytes)) {
    const spec = registry.get(dataset);
    if (spec === undefined) throw new BackupError({ code: "unknown_dataset", dataset });
    if (policy.light && !spec.light) continue;
    const json = Uint8Array.from(canonicalJson(input.datasets[dataset]));
    if (json.length > spec.max_bytes) {
      throw new BackupError({ code: "bundle_too_large", dataset, bytes: json.length, cap: spec.max_bytes });
    }
    plain.push([dataset, json]);
  }
  const bundle_id = uuidFrom(rng.draw(16));
  const records: EncryptedRecord[] = [];
  for (const [dataset, json] of plain) {
    const nonce = rng.draw(12);
    const record = { record_id: dataset, dataset, generation: input.generation };
    const ciphertext = await seal(input.key, nonce, json, recordAad(bundle_id, record));
    records.push({ ...record, suite: suite(AES_GCM), nonce: base64url(nonce), ciphertext: base64url(ciphertext) });
  }
  const bundle: EncryptedBundle = {
    v: BUNDLE_V, bundle_id, identity_id: input.identity_id, created_at: input.created_at,
    generation: input.generation, ciphertext_suite: suite(AES_GCM), slots: [...input.slots], records, ext: {}, extra: {},
  };
  const bytes = Uint8Array.from(canonicalJson(bundle));
  if (bytes.length > policy.max_bundle_bytes) {
    throw new BackupError({ code: "bundle_too_large", dataset: null, bytes: bytes.length, cap: policy.max_bundle_bytes });
  }
  return bytes;
}
