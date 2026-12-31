// `importBundle`: serialized bundle bytes in, plaintext datasets out (pure). any failure throws a
// typed `BackupError` and returns nothing; there is no partial import.

import { AES_GCM, BackupError, bytes, invalid, isSuite, open, parseBundle, type KeySlot } from "./bundle.js";
import { recordAad } from "./build.js";
import type { DatasetRegistry, Datasets, SizePolicy } from "./datasets.js";
import { openSlot, type Unlock } from "./slots.js";

/**
 * an opened bundle. `key` and `slots` let the restored device build the next bundle; datasets no
 * local registration knows are kept as they are.
 */
export interface Imported {
  bundle_id: string;
  identity_id: string;
  created_at: number;
  generation: number;
  key: Uint8Array<ArrayBuffer>;
  slots: KeySlot[];
  datasets: Datasets;
}

/**
 * assumption (CHAT): json the platform parses but serde_json refuses (a lone surrogate escape,
 * nesting past 128, a duplicate key, `1.0` for an integer) is not refused here.
 */
export function parseJson(input: Uint8Array, failure: BackupError): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input));
  } catch {
    throw failure;
  }
}

export async function importBundle(
  input: Uint8Array, unlock: Unlock, registry: DatasetRegistry, policy: SizePolicy,
): Promise<Imported> {
  if (input.length > policy.max_bundle_bytes) {
    throw new BackupError({ code: "bundle_too_large", dataset: null, bytes: input.length, cap: policy.max_bundle_bytes });
  }
  const bundle = parseBundle(parseJson(input, invalid("malformed")));
  if (!isSuite(bundle.ciphertext_suite, AES_GCM)) throw invalid("unknown_suite");
  const key = await openSlot(bundle.slots, unlock);
  const datasets: Array<[string, unknown]> = [];
  for (const record of bundle.records) {
    if (!isSuite(record.suite, AES_GCM)) throw invalid("unknown_suite");
    if (record.generation !== bundle.generation) throw invalid("malformed");
    if (datasets.some(([dataset]) => dataset === record.dataset)) throw invalid("duplicate_dataset");
    const aad = recordAad(bundle.bundle_id, record);
    const plain = await open(key, bytes(record.nonce, 12), bytes(record.ciphertext), aad, "tampered");
    const value = parseJson(plain, invalid("dataset_invalid"));
    const spec = registry.get(record.dataset);
    if (spec !== undefined && (plain.length > spec.max_bytes || !spec.validate(value))) throw invalid("dataset_invalid");
    datasets.push([record.dataset, value]);
  }
  const { bundle_id, identity_id, created_at, generation, slots } = bundle;
  return { bundle_id, identity_id, created_at, generation, key, slots, datasets: Object.fromEntries(datasets) };
}
