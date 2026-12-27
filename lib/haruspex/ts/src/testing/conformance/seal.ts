import type { SealStore } from "../../seal/store.js";

/** every seal store adapter must pass this (the rust suite in testing/conformance/seal.rs). */
export async function runSealStoreSuite(store: SealStore): Promise<void> {
  const load = async (device: string) => {
    const state = await store.load(device);
    return state && Array.from(state).join(",");
  };
  const expect = (actual: string | undefined, wanted: string | undefined, what: string) => {
    if (actual !== wanted) throw new Error(`seal store conformance: ${what}`);
  };
  expect(await load("a"), undefined, "an unknown device has no state");
  await store.delete("a");
  await store.save("a", Uint8Array.of(1, 2, 3), 1);
  await store.save("b", Uint8Array.of(9), 1);
  expect(await load("a"), "1,2,3", "a saved snapshot loads");
  await store.save("a", Uint8Array.of(4), 2);
  expect(await load("a"), "4", "a save replaces the previous snapshot");
  await store.delete("a");
  expect(await load("a"), undefined, "a deleted snapshot is gone");
  expect(await load("b"), "9", "deleting one device leaves the others");
}
