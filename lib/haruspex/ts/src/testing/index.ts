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
  makeGroupSummary,
  makeGroupMember,
  makeHubAccountState,
  type HubAccountStateData,
  type HubAccountStateCommands,
  createHubClientDouble,
  createHubSelectionDouble,
  type HubClientDoubleOptions,
  type HubSelectionDoubleOptions,
  storyPeople,
  addFriendStage,
  addFriendStateFixtures,
  cast,
  castByKey,
  castKey,
  castSigner,
  createLoopbackNetwork,
  createManualClock,
  createSeqIds,
  expectScenarioPasses,
  parseDuration,
  parseScenario,
  runScenario,
  buildWorld,
  countingTransport,
  castDirectory,
  expectDeclaredNotices,
  previousPeers,
} from "./browser.js";
export {
  createFakeWebauthnTransport,
  FAKE_CEREMONY_DEPS,
  FAKE_CREDENTIAL,
  FAKE_REGISTRATION_CHALLENGE,
  FAKE_AUTHENTICATION_CHALLENGE,
  resetFakeCeremonyDeps,
} from "./doubles/webauthn-mocks.js";
export { createFakeEndpointAdapter } from "./fixtures/state-fixtures.js";
export { loadProtocolFixtures, loadProtocolFixture } from "./fixtures/protocol-fixtures.js";
export { setupFakeIndexedDB, teardownFakeIndexedDB } from "./idb-harness.js";
export { friendListStage, friendRequestsStage } from "./fixtures/friends-requests-fixtures.js";
