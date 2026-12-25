// sealed threads: the rust seal manager through its wasm build, and where its state is kept.
export * from "./wasm/index.js";
export type { SealStore } from "./store.js";
export { createMemorySealStore, runSealStoreSuite } from "./memory.js";
export { createIndexedDbSealStore } from "./idb.js";
// the chat `SealPort` over this manager, for `PeerOptions.chat`.
export { createManagedSeal, type ManagedSeal, type ManagedSealOptions } from "../peer/core/chat/seal.js";
