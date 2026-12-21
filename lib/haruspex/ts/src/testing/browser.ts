// browser-compatible testing fixtures; the node entry also exports these.
// vitest doubles, protocol file loaders, and the indexeddb harness are
// available from the node entry only.
export { makeIdentity, makeIdentities } from "./identity-fixtures.js";
export {
  makeKnockScope,
  makeKnockRecord,
  makeKnockDecision,
  makeKnockRecords,
} from "./knock-fixtures.js";
export {
  makeFriendDirectoryEntry,
  makeFriendDirectoryEntries,
  makeSavedRemote,
  makePendingRemote,
  type SavedRemote,
  type PendingRemote,
} from "./state-data-fixtures.js";
export { MemoryGrantPreview, MemoryStrongAuthorizer } from "./knock-authorizer.js";
export {
  makeGroupSummary,
  makeGroupMember,
  makeHubAccountState,
  type HubAccountStateData,
  type HubAccountStateCommands,
} from "./group-doubles.js";
export {
  createHubClientDouble,
  createHubSelectionDouble,
  type HubClientDoubleOptions,
  type HubSelectionDoubleOptions,
} from "./hub-doubles.js";
export { storyPeople, addFriendStage, addFriendStateFixtures } from "./view-model-fixtures.js";
export { friendListStage, friendRequestsStage } from "./friends-requests-fixtures.js";
export { createManualClock } from "./peer/clock.js";
export { createLoopbackNetwork } from "./peer/loopback.js";
export { expectScenarioPasses, parseDuration, parseScenario, runScenario } from "./peer/scenario.js";
export { buildWorld, countingTransport, castDirectory } from "./peer/world.js";
export { expectDeclaredNotices, previousPeers, type DeclaredScenario } from "./peer/declared.js";
export { cast, castByKey, castKey, createSeqIds } from "./cast.js";
