// browser-safe testing fixtures. helpers that need vitest, node builtins or
// fake-indexeddb are exported from `./vitest.ts` (`@freqhole/haruspex/testing/vitest`).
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
  makeLychgateAccountState,
  type LychgateAccountStateData,
  type LychgateAccountStateCommands,
} from "./doubles/group-doubles.js";
export {
  createLychgateClientDouble,
  createLychgateSelectionDouble,
  type LychgateClientDoubleOptions,
  type LychgateSelectionDoubleOptions,
} from "./doubles/lychgate-doubles.js";
export { storyPeople, addFriendStage, addFriendStateFixtures } from "./fixtures/view-model-fixtures.js";
export { friendListStage, friendRequestsStage } from "./fixtures/friends-requests-fixtures.js";
export { createManualClock } from "./peer/clock.js";
export {
  start as startPersona, type PersonaAppAction, type PersonaCastMember, type PersonaStartOptions,
} from "./peer/persona.js";
export { personaSchema, type Persona } from "./world/persona.js";
export { world as castWorld } from "./world/world.generated.js";
export { castSeed } from "./world/seed.js";
export { createLoopbackNetwork } from "./peer/loopback.js";
export { createHttpChannel } from "./peer/bridge-channel.js";
export { createScenarioStepper, expandScenario, expectScenarioPasses, parseDuration, parseScenario, runScenario, settleScenario } from "./peer/scenario.js";
export { buildAddressWorld, buildWorld, countingTransport, castDirectory, type SeededWorld, type SeededWorldOptions } from "./peer/world.js";
export { buildScenarioWorld } from "./peer/scenario-world.js";
export { expectDeclaredNotices, previousPeers, type DeclaredScenario } from "./peer/declared.js";
export { cast, castByKey, castKey, castSigner, createSeqIds } from "./peer/cast.js";
export { createBootstrapTestPorts, createMemoryBootstrapStore } from "./bootstrap/ports.js";
export { runSealStoreSuite } from "./conformance/seal.js";
export { runInboxStoreSuite } from "./conformance/inbox.js";
