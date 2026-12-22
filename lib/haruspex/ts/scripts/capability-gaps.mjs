import { IMPLEMENTED_CAPABILITIES } from "../src/peer/capabilities.ts";
import { collectNeeds } from "./needs.mjs";

const milestones = {
  accessRequests: "FED1",
  appConsent: "M5",
  avatarBlob: "AV1",
  backupExport: "DEV2",
  chatDelivery: "EX1",
  chatHistory: "EX1",
  connectedInstances: "FED1",
  connectionControl: "L2",
  deviceLink: "DEV1b",
  devicePresence: "DEV1d",
  deviceSync: "DEV1c",
  devices: "DEV1d",
  extensionSupport: "EX1",
  grantLifetime: "FED1",
  groupAccess: "FED1",
  groupDirectory: "FED1",
  groupMembershipCredentials: "FED1",
  identityMove: "DEV2",
  instanceTrust: "FED1",
  reactions: "EX1",
  readMarkers: "EX1",
  relayMarker: "EX1",
  requestExpiry: "EX1",
  resendRequest: "EX1",
  retry: "EX1",
  sealedBackup: "DEV2",
  sendMessage: "EX1",
  setProfile: "L3",
  settings: "EX1",
  versionPolicy: "EX1",
};

export function capabilityReport(cwd) {
  const needs = collectNeeds(cwd);
  const gaps = [...needs]
    .filter(([name]) => !IMPLEMENTED_CAPABILITIES.has(name))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, files]) => ({ capability: `peer.${name}`, milestone: milestones[name] ?? null, files: [...files] }));
  return {
    annotated: Object.fromEntries([...needs].map(([name, files]) => [name, [...files]])),
    implemented: [...IMPLEMENTED_CAPABILITIES],
    gaps,
  };
}
