// framework-free flow state machines. each flow is a pure machine
// (send(event) -> effects) plus a bundled effect runner over injected
// deps; solid/pixi/react shells all drive the same machine. the ./solid
// subpath ships optional rendered components over these.

export {
  COMPLETE_DISMISS_MS,
  DISMISS_TIMER_ID,
  initialContext,
  projectState,
  transition,
} from "./add-peer/machine.js";
export type { AddPeerContext, TransitionResult } from "./add-peer/machine.js";
export { createAddPeerFlow } from "./add-peer/runner.js";
export type { AddPeerFlow } from "./add-peer/runner.js";
export {
  createPendingConnectionSchema,
  createPendingConnectionStore,
  type StoredPendingRemote,
} from "./add-peer/idb-pending-store.js";
export {
  createSavedConnectionSchema,
  createSavedConnectionStore,
  type StoredConnection,
} from "./add-peer/idb-saved-store.js";
export type {
  AddPeerEffect,
  AddPeerEvent,
  AddPeerFlowDeps,
  AddPeerState,
  ConnectionOutcome,
  KnockStatusOutcome,
  PeerServerInfo,
  PeerTarget,
  PendingRemote,
  PendingRemoteStage,
  SavedRemote,
} from "./add-peer/types.js";
export {
  createLinkDeviceFlow,
  type LinkDeviceFlow,
  type LinkDeviceFlowDeps,
  type LinkDeviceFlowOptions,
  type LinkDeviceMode,
  type LinkDeviceStage,
  type LinkDeviceState,
} from "./link-device/runner.js";
