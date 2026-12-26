import type { PeerCapability } from "./api.js";

export const IMPLEMENTED_CAPABILITIES: ReadonlySet<PeerCapability> = new Set([
  "addFriend", "respondToRequest", "ignoreRequest", "requestInbox", "requestOutcomes", "friendDirectory",
  "friendManagement", "friendTags", "presence", "lastSeen", "profileDisclosure",
  "devices", "deviceActivity", "deviceLink", "deviceOps", "setProfile", "versionPolicy", "groups",
  "requestExpiry", "retry", "introductions", "deviceSync", "avatarBlob", "extensionSupport", "appConsent",
  "relayList", "relayPolicy",
]);
