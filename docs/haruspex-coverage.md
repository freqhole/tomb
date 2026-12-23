# haruspex coverage: every feature, where it is demoed, and which card gets it there

planner, 2026-12-23. for the owner only; short-lived. the owner's rule: lead with working demos. a feature counts as done for ux purposes when it works in (1) the live social panel story, (2) the hello apps if they are production-like features, or the cast app if they need seed data, (3) the tour when it is a flow a new person must learn. the source list is the 47 `PeerCapability` names in `ts/src/peer/api.ts`; `IMPLEMENTED_CAPABILITIES` in `ts/src/peer/capabilities.ts` marks 16 of them. that set is stale in places (marked "verify").

## built and demoed in the live panel and the hello apps (16)

addFriend, respondToRequest, requestInbox, requestOutcomes, friendDirectory, friendManagement, friendTags, presence, lastSeen, profileDisclosure, devices, deviceActivity, deviceLink, deviceOps, setProfile, versionPolicy. gaps in the demos themselves: devices, deviceActivity, deviceLink and deviceOps have components and stories but no panel section yet (SEC-UX-1); profileDisclosure has no visible setting in the panel (POL-1); friendTags are not editable in the panel (verify).

## probably built in the library, not annotated or not in the panel (verify first; the audit card AUDIT-1 settles each)

| capability | evidence | what is missing |
| --- | --- | --- |
| requestExpiry, resendRequest, retry | relay and retry scenarios pass in ts and rust | facade annotation and a panel control (resend, expired state) |
| avatarBlob | AVATAR-2b accepted | annotation; the upload picker is mounted in profile edit by UX-2 |
| extensionSupport | profile ext namespaces accepted | annotation; no demo |
| deviceSync | device-sync v2 accepted | annotation; shows in SEC-UX-1 |
| introductions | introduction field in the friend request | a visible "who is asking" card (the people-in-common design is parked) |
| relayPolicy | relay option in `PeerOptions` | a settings row |
| settings | reachability and presence are settable | the settings facade as one thing, plus the rows below |
| relayMarker | no owning card | a "reached through a relay" marker on a friend row; decide: build or delete |

## not built, and the card that builds it

| area | capabilities | card (order) | notes |
| --- | --- | --- | --- |
| settings completeness | connectionControl, backupExport, destroyIdentity, relayList | SET-1 (new, below), after POL-1 | the `DangerZone` and `SettingsScreen` components exist with stories but the live panel's settings tab only shows two rows |
| groups | groupDirectory (and the member side of groupMembershipCredentials) | GROUPS-1a (running), GROUPS-1b, GROUPS-1r | invites, accept, leave, remove, delete |
| access | appConsent, accessRequests, groupAccess, grantLifetime | ACCESS-1, ACCESS-1r | knocks, grants, app consent; needs the group and role code from GROUPS |
| devices and keys | deviceSightings, devicePresence, identityMove, sealedBackup | SEC-UX-1, SEC-spec, SEC-1 | identityMove and sealedBackup wait for the recovery design (a security key is the likely shape) |
| federation | instanceTrust, connectedInstances, groupMembershipCredentials (instance side) | FED1 (sidebar) | lychgate hosting and signed group log |
| chat | sendMessage, reactions, chatDelivery, chatHistory, readMarkers | CHAT-0, SEAL-1 (parked) | direct and unsealed first, sealing later |
| inbox | crossAppDelivery, opaqueActions, inlineDecisions, appBadge, friendsProjection, profileProjection | SHARE-1 (later, with the app-specific sharing demos and chat) | app concern: how the inbox is displayed |

## the settings tab today versus where it must go

the live panel's settings tab shows "who can reach me" and "who can see me online". target sections, each live in the panel story and in the hello apps: privacy (reachability, presence, who can see my profile fields, friend requests), connection (relays: policy and list, pause), security and devices (SEC-UX-1: devices, security keys, key replacement, lost or stolen, protection checklist; a section inside settings, not a tab), backup (export), and a danger zone at the bottom (destroy). the destroy options did not disappear in a regression: the live panel built in PANEL-LIVE never included the `DangerZone` component (the old static preview did), and `peer.destroyIdentity` has never been implemented, so there was nothing to show.

## open design question for destroy

what does "destroy identity and data" mean? two honest versions: (a) erase this device: remove this device from the identity (friends and siblings are told), wipe its local stores and key, return to first run; (b) retire the whole identity: remove every device and publish a tombstone. recommended v1: (a) only, with a clear line that other devices and the identity itself are untouched; (b) later with the recovery design. the first-run guard must treat a destroyed device as an empty install.
