/** content-addressed profile pictures, keyed by their blake3 reference. */
export interface AvatarStore {
  get(hash: string): Promise<string | undefined>;
  put(hash: string, data: string): Promise<void>;
  delete(hash: string): Promise<void>;
  /** keys only, so cleanup can sweep orphaned pictures even after a restart. */
  keys(): Promise<readonly string[]>;
}
