# PEER-D progress

## cards

| card | status | last update |
|---|---|---|
| SET-1 erase device and destroy identity | blocked: lifecycle contract needed | 2026-12-26 |
| relay list and policy | done: existing facade, bridge, validation, and shared scenarios | 2026-12-26 |
| connection control | blocked: transport lifecycle contract needed | 2026-12-26 |
| remote backup export | blocked: host export provider needed | 2026-12-26 |
| APP-VIS shared apps | existing visibility plumbing; intended friend-facing behavior needs a scenario | 2026-12-26 |
| bridge device snapshot and capabilities | done: bridge data, remote projection, and capabilities | 2026-12-26 |
| device rename | pending | 2026-12-26 |
| connected-apps empty-state support signal | done: explicit empty access and app collections | 2026-12-26 |

## assumptions

- typed confirmation belongs to the UI; the headless facade accepts a destroy request.
- the ~10 second announce window is best effort, after which identity and local device state are wiped.
- work is limited to peer core, bridge, and remote peer surfaces in TypeScript and Rust; no `ts/src/solid` edits.
- CHAT-LIVE owns testing exports and the necropolis CLI; report any required integration points without editing them.

## decisions needed

- none yet.

## hard problems logged

- none yet.

## reuse audit

- `PeerSettingsApi` already exposes relay CRUD/policy and `exportBackup`; `assemblePeer` wires relay changes into the existing core.
- Rust `PeerCore` already exposes relay connections, relay policy changes, and backup export; `PeerBridge` already has matching relay and backup commands.
- TS `createRemotePeer` already parses relay connection responses and backup byte arrays, and sends the existing settings commands.
- TS app registry and request projection already carry visibility and shared-app claim data; Rust app registry stores visibility.
- existing TS scenario harness is in `src/testing/peer`; Rust core integration coverage is in `src/peer/core/tests.rs`.
- Rust `PeerCore::export_backup` is currently an unconditional `NotAvailable`; bridge export cannot produce bytes until its host supplies the provider.
- Rust transport has `start` and terminal `shutdown`, but no reversible stop/start contract; the core starts transport after its first snapshot.
- no peer-core identity-destroy announcement protocol, whole-identity erase port, or generic store wipe operation was found.
- current app visibility rules expose public apps in friend-request hints and keep invite-only registrations local; bridge and TS tests cover that behavior.
- the Rust bridge now includes configured device history, current device key, clock time, and device capability flags; the TS remote uses the existing device projector.
- bridge `access` and `registeredApps` are now always present, including when empty; the remote advertises app-consent/access-request support only when both fields exist.

## baseline

- TS peer facade/remote/scenario tests: 165 passed, 8 skipped.
- Rust peer core tests: 44 passed.

## decisions needed

- SET-1: define the signed/best-effort friend announcement and the host-owned wipe boundary, including whether the 10-second window is fixed and how failures are reported.
- connection control: define reversible start/stop behavior for transports whose current shutdown is terminal.
- remote backup export: provide a host backup-export port and define whether this remains `settings.exportBackup` or becomes a remote `backup` facade.
- APP-VIS: define which apps friends can see and where they request access; current public/invite-only friend-request hints are not a friend-facing app directory.
- CHAT-LIVE needs to expose the new lifecycle/relay/connection/backup/app operations in both scenario runners before shared fixtures can exercise them.
- SETTINGS-2 addendum: keep security facades deferred; the security section remains hidden.
- `devices/ops.ts` and Rust `devices/ops.rs` have no device-rename operation. their shared signed statement already carries optional `label`, currently accepted only for `add_key` and limited to 64 Unicode code points.
- `openLinkOffer` is currently explicitly `not_implemented` on the Rust peer bridge; `linkNewDevice`, its controls, and device removal/restoration are already registered.
- CHAT-LIVE should add device rename to the shared TS/Rust scenario runners and testing exports after the rename facade is implemented; do not edit those exports or the necropolis CLI here.

## files touched by card

- SET-1: none.
- relay list and policy: none.
- connection control: none.
- remote backup export: none.
- APP-VIS: none.
- bridge device snapshot and capabilities: `rust/src/peer/core/devices/mod.rs`, `rust/src/peer/bridge.rs`, `rust/tests/peer_bridge.rs`, `rust/fixtures/peer/snapshot.json`, `ts/src/peer/remote.ts`, and `ts/src/peer/remote.test.ts`; TS reuses `projectDevices`.
- device rename: none.
- connected-apps empty-state support signal: `rust/src/peer/bridge.rs`, `rust/tests/peer_bridge.rs`, `rust/fixtures/peer/snapshot.json`, and `ts/src/peer/remote.ts` / `remote.test.ts`.

## verification

- `cargo test --features test-utils --test peer_bridge`: 16 passed.
- `cargo fmt -- --check`: passed.
- `npm exec vitest run src/peer/remote.test.ts`: 22 passed.
- `npm run typecheck`: passed.
