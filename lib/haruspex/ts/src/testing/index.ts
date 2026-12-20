// node test utilities include the browser-compatible fixture exports as
// well as vitest doubles, protocol file loaders, and the indexeddb harness.

export {
  makeIdentity,
  makeIdentities,
  makeKnockScope,
  makeKnockRecord,
  makeKnockDecision,
  makeKnockRecords,
  makeFriendDirectoryEntry,
  makeFriendDirectoryEntries,
  makeSavedRemote,
  makePendingRemote,
  type SavedRemote,
  type PendingRemote,
  MemoryGrantPreview,
  MemoryStrongAuthorizer,
  storyPeople,
  addFriendStage,
  addFriendStateFixtures,
} from "./browser.js";
export {
  createFakeWebauthnTransport,
  FAKE_CEREMONY_DEPS,
  FAKE_CREDENTIAL,
  FAKE_REGISTRATION_CHALLENGE,
  FAKE_AUTHENTICATION_CHALLENGE,
  resetFakeCeremonyDeps,
} from "./webauthn-mocks.js";
export { createFakeEndpointAdapter } from "./state-fixtures.js";
export { loadProtocolFixtures, loadProtocolFixture } from "./protocol-fixtures.js";
export { setupFakeIndexedDB, teardownFakeIndexedDB } from "./idb-harness.js";
