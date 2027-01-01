# TAURI-ZOD

| card | status | last update |
| --- | --- | --- |
| bridge snapshot | done | 2026-12-26 15:55 -0500 |
| remote diagnostics | done | 2026-12-26 15:51 -0500 |
| bridge-to-remote fixture | done | 2026-12-26 15:55 -0500 |

## assumptions
- preserve existing uncommitted changes in the owned files and shared fixture.

## decisions needed
- none; owner authorized the three related Rust files for this fix only.

## hard problems
- the inner history struct serializes `rules_too_new` in snake case; the outer snapshot alone has `rename_all = "camelCase"`.
- `bridge_device_snapshot` currently always sets the flag to false and propagates `DeviceRulesTooNew`; matching the TS directory requires changing that device module.
- the main peer snapshot and inbox device-security source also replay the history and propagate the too-new error before the bridge can emit its flag.

## files
- progress: `docs/progress/TAURI-ZOD.md`
- remote diagnostics: `lib/haruspex/ts/src/peer/remote.ts`, `lib/haruspex/ts/src/peer/remote.test.ts`
- bridge contract, tests and fixture: `lib/haruspex/rust/src/peer/bridge.rs`, `lib/haruspex/rust/tests/peer_bridge.rs`, `lib/haruspex/rust/fixtures/peer/device-snapshot.json`.
- authorized source: `lib/haruspex/rust/src/peer/core/devices/mod.rs`, `lib/haruspex/rust/src/peer/core/mod.rs`, `lib/haruspex/rust/src/peer/core/notifications/sources.rs`.

## reuse
- reuse `PeerCore::bridge_device_snapshot`, `Context::own_device_history_with_set`, and `DeviceOpError::DeviceRulesTooNew` in the device module.
- reuse the existing Rust scenario fixtures and TS `createRemotePeer` loopback tests.

## baseline
- configured Rust bridge test: 1 passed.
- TS remote tests: 22 passed.

## verification
- Rust bridge tests: 17 passed, including a signed too-new-rules history.
- TS remote tests: 25 passed, including configured and unconfigured shared snapshots, frozen rules, and nested union diagnostics.
- TypeScript package typecheck and scoped lint: passed.
- Rust format check: passed.
- initial lint/typecheck commands ran from the wrong directory; reran successfully from the package.

## decisions taken
- return the same frozen, empty history as the TS device directory for too-new rules; expose a peer finding while omitting unprojectable device-security entries.
- the hello-tauri entry imports the tested TS source directly; the configured fixture was captured from the actual Rust bridge and asserted equal there.
- the hello-tauri application build was not run; the requested minimum verification used the captured snapshot through its TS parser.

## diff review
- tracked working-tree diff across the seven touched code files: 365 added, 56 removed; includes substantial pre-existing edits, not just this card.
- new captured fixture: 92 lines; its size is the complete bridge output used to catch cross-language shape drift.
- the only new helper, `snapshotIssue`, walks nested Zod union errors; no equivalent path formatter was found.
- no new dependency, schema relaxation, migration, or git mutation.
