export type { IdentityStore, P2PIdentity } from "./types.js";

export type { IdentitySource } from "./idbStore.js";
export {
  createIdbIdentityStore,
  databaseExists,
  identitySourceAvailable,
  openExistingDatabase,
  readIdentityFrom,
  writeIdentityTo,
} from "./idbStore.js";

export type { ResolveIdentityOptions } from "./resolve.js";
export { persistIdentity, resolveIdentity } from "./resolve.js";

export type { AcquireNodeLeadershipOpts } from "./webLocks.js";
export { acquireNodeLeadership, LOCK_NAME } from "./webLocks.js";

export type { PeerTrustSummary, StoredPeerNode, StoredPeerUser } from "./idb-peer-trust-store.js";
export { createIdbPeerTrustStore, createPeerTrustSchema } from "./idb-peer-trust-store.js";

export * from "./foundation/index.js";
export { UnavailableStrongAuthorizer } from "./strong-authorizer.js";
export * from "./succession.js";

export type { Signature, SignatureSuite, Signer, VerifySignature } from "./signing.js";
export { ed25519Signer } from "./ed25519.js";
export {
  isSignature,
  MAX_SIGNATURE_SUITE_BYTES,
  MAX_SIGNATURE_VALUE_BYTES,
  verifySignature,
} from "./verify-signature.js";
