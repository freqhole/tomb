/** private, registry-based social inbox contracts and memory adapter. */
export * from "./model.js";
export * from "./app-display.js";
export { dispatchInboxAuthorized, listInboxAuthorized } from "./access.js";
export type { InboxReadError, InboxWriteError } from "./access.js";
export { inboxItemBodySpec, inboxItemFromWire, inboxItemToWire } from "./record.js";
export type { InboxRecordOptions } from "./record.js";
export { createMemoryInboxStore } from "./memory.js";
export { createSocialInboxStore } from "./social-store.js";
export type { SocialInboxStoreOptions } from "./social-store.js";
export { runInboxStoreSuite } from "./memory.js";
export {
  createSharePolicy,
  defaultSharePolicy,
  sendShare,
  sendGroupInvite,
  deliverToResourceAdmins,
} from "./share.js";
export type {
  SharePolicy,
  SharePolicyValidationError,
  ShareApp,
  DeliveryStatus,
  InboxDeliveryPort,
  InboxDeliveryError,
  SendShareInput,
  DeliveryReport,
  SendShareOutput,
  ShareError,
  PreparedOffer,
} from "./share.js";
