// browser-compatible testing fixtures; the node entry also exports these.
// vitest doubles, protocol file loaders, and the indexeddb harness are
// available from the node entry only.
export { makeIdentity, makeIdentities } from "./fixtures/identity-fixtures.js";
export {
  makeKnockScope,
  makeKnockRecord,
  makeKnockDecision,
  makeKnockRecords,
} from "./fixtures/knock-fixtures.js";
export {
  makeFriendDirectoryEntry,
  makeFriendDirectoryEntries,
  makeSavedRemote,
  makePendingRemote,
  type SavedRemote,
  type PendingRemote,
} from "./fixtures/state-data-fixtures.js";
export { MemoryGrantPreview, MemoryStrongAuthorizer } from "./doubles/knock-authorizer.js";
export {
  makeGroupSummary,
  makeGroupMember,
  makeHubAccountState,
  type HubAccountStateData,
  type HubAccountStateCommands,
} from "./doubles/group-doubles.js";
export {
  createHubClientDouble,
  createHubSelectionDouble,
  type HubClientDoubleOptions,
  type HubSelectionDoubleOptions,
} from "./doubles/hub-doubles.js";
export { storyPeople, addFriendStage, addFriendStateFixtures } from "./fixtures/view-model-fixtures.js";
export { friendListStage, friendRequestsStage } from "./fixtures/friends-requests-fixtures.js";
export { createManualClock } from "./peer/clock.js";
export { createLoopbackNetwork } from "./peer/loopback.js";
export { createScenarioStepper, expectScenarioPasses, parseDuration, parseScenario, runScenario, settleScenario } from "./peer/scenario.js";
export { buildWorld, countingTransport, castDirectory } from "./peer/world.js";
export { expectDeclaredNotices, previousPeers, type DeclaredScenario } from "./peer/declared.js";
export { cast, castByKey, castKey, castSigner, createSeqIds } from "./peer/cast.js";
