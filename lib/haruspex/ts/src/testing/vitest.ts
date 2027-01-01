// testing helpers that need vitest, node builtins or fake-indexeddb; the
// browser-safe fixtures are exported from `./index.ts` (`@freqhole/haruspex/testing`).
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
