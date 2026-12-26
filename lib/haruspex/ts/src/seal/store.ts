/**
 * where a device's sealed state is kept between runs: one opaque snapshot per device, replaced
 * after every change (the manager's `Effects.state`). the snapshot holds private keys. indexeddb
 * may keep a replaced value until the browser compacts its files, so forward secrecy in a browser
 * is best effort; the rust sqlite adapter overwrites it.
 */
export interface SealStore {
  load(device: string): Promise<Uint8Array | undefined>;
  /** replaces the device's snapshot; `now` is milliseconds, kept as the write time. */
  save(device: string, state: Uint8Array, now: number): Promise<void>;
  delete(device: string): Promise<void>;
}
