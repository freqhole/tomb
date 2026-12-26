# SETTINGS-2 progress

## cards

| card | status | last update |
|---|---|---|
| SETTINGS-2 | partial: PEER-D needs | 2026-12-26 15:01 -05:00 |

## assumptions

- reuse existing facades and components; hide controls without working actions.
- chat UI belongs to CHAT-ACTIONS-UI and is outside this card.

## decisions needed

- none yet.

## hard problems logged

- `PeerDevices` has no rename method; security-key, key-rotation and emergency-removal facades are absent.
- the remote snapshot discards device entries and its capability set omits device support, even though its bridge exposes device commands.
- the Rust bridge omits `snapshot.access` when it is empty; older bridges also omit it, so absence cannot establish consent support.

## reuse

- `deviceViews`, `DeviceList`, and `DeviceLink` for existing device projections and linking.
- `ConnectedApps` and `AppConsent` for grants and pending requests; `peer.apps.list()` for registered metadata.
- the existing panel command runner surfaces rejected actions.

## baseline

- scoped settings and social-panel vitest: 49 passed.
- scoped ESLint: passed.
- first invocations from the repository root used the wrong configuration; reran from the package.

## implementation

- default local panel wiring reuses the device projection, removal confirmation, link comparison, app consent and connected-app components.
- remote devices remain hidden: bridge snapshots omit device history. remote connected apps are available when the bridge supplies access data; an empty access snapshot cannot be distinguished from an older unsupported bridge.
- no security row or rename control is fabricated.

## section states

| section | hello-pwa | hello-tauri |
|---|---|---|
| devices | list, remove and link wired; rename unavailable | hidden: device history and capabilities not projected over the bridge |
| connected apps | pending consent, active grants and revoke wired | wired when the bridge supplies access data; hidden when access is absent |
| security | hidden: required security facades absent | hidden: required security facades absent |

## PEER-D needs

- expose complete device snapshots and truthful device-link/device-ops capabilities through the Rust bridge and `RemotePeer`.
- expose a device-rename command and synchronize its label in local and remote snapshots.
- distinguish an empty supported access snapshot from an unsupported bridge, so connected apps remains available when empty.
- provide security-key, key-rotation and emergency-removal facades before exposing the existing security section.
- SETTINGS-1 also lists relay list/policy, remote backup export, identity destruction and connection control.

## validation

- scoped vitest: 65 passed, including real local link/removal, consent/revoke, refusal and remote consent.
- settings Storybook: 36 passed.
- scoped ESLint, TypeScript typecheck, token check, color check and diff whitespace check: passed.
- package, hello-pwa and hello-tauri frontend builds: passed; example builds reported existing Vite chunk/config warnings.
- no public exports changed; public-surface snapshot not required. no live desktop interaction was performed.
- tracked diff at final review: 190 additions and 20 removals across the shared catalog and two existing panel files; this includes pre-existing SETTINGS-1 and concurrent chat catalog changes. the new test file adds 175 lines. the additions cover integration and failure-path tests rather than a replacement; no duplicate implementation was introduced.
- simplify pass: removed an unnecessary blank line; reused existing projections, components, loading state and command runner.

## hooks

- `peer.devices.linkNewDevice`, `peer.devices.removeDevice`, `peer.apps.list`, `peer.apps.grant`, `peer.apps.decline`, `peer.apps.revoke`, and `peer.snapshot()`; hosts may still supply their own panel sections.

## files touched

- `lib/haruspex/ts/src/solid/ui/social-panel/settings-tab.tsx` — default device and consent integration.
- `lib/haruspex/ts/src/solid/ui/social-panel/tabs.tsx` — pass the existing command runner.
- `lib/haruspex/ts/src/solid/ui/social-panel/settings-tab.test.tsx` — integration coverage.
- `lib/haruspex/rust/i18n/en-US/haruspex.ftl` and `lib/haruspex/ts/src/i18n/generated.ts` — no-expiration translation.
- `docs/progress/SETTINGS-2.md` — progress tracking.
