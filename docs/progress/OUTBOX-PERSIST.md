# OUTBOX-PERSIST

| card | status | last update |
| --- | --- | --- |
| OUTBOX-PERSIST | blocked on Rust verification | 2026-12-26 15:08 -0500 |

## assumptions
- keep the outbox generic; leave chat record replacement to CHAT-EVENTS-1a.
- do not backfill pre-outbox rows or change memory-store persistence.

## reuse
- reuse `peer_outbox` opaque records, social-store transactions and startup sweeps in both cores.
- reuse IndexedDB and SQLite social adapters, existing inbox failure projection, and shared outbox scenarios.

## decisions needed
- none yet.

## hard problems
- existing restart scenario uses memory-backed worlds; persistent-store and interrupted-send coverage is missing.
- baseline: Rust outbox checks passed; TypeScript peer checks passed, but an unrelated device scenario timed out.
- TypeScript close waited for queued commands before interrupting a stalled outbox send; close now interrupts first and leaves interrupted dispatch pending.
- SQLite file-backed restart test for custom kinds passed; expanded built-in-kind test is waiting on a shared cargo build lock.
- TypeScript IndexedDB built-in kinds and interrupted/offline/exhausted scenarios pass; scoped lint passes.
- not mine: `lib/haruspex/ts/src/solid/ui/chat/reactions/reactions.test.tsx`: TypeScript typecheck reports incorrect controller arguments and missing `handlers`.
- Rust built-in-kind scenario first failed because its fixtures lacked the peer-core friends grant; the test fixture now seeds that grant for each peer.
- not mine: `lib/haruspex/rust/src/peer/core/devices/mod.rs:102`: `PeerCore::key` is missing, blocking recompilation and re-verification of both Rust tests.
- TypeScript shutdown cannot cancel an arbitrary app handler's promise; handlers must use the item id for idempotent replay.

## verification
- Rust baseline outbox tests: 3 passed.
- Rust SQLite custom-kind restart test: passed before the final test-fixture additions.
- Rust SQLite built-in-kind test: awaiting rerun after fixing its fixture; current build blocked by the concurrent devices edit.
- TypeScript peer tests: 15 passed; shared outbox scenarios: 10 passed; scoped ESLint and Rust test formatting: passed.
- TypeScript full typecheck: blocked by unrelated concurrent UI errors. The full build was not run because it rewrites shared generated i18n files.

## change size
- code and tests: 529 lines added, 1 removed; most additions are file-backed restart scenarios, not another outbox or store.
- documentation: 6 lines added to `social-api.md`; this progress file is local task tracking.

## files touched
- OUTBOX-PERSIST: `docs/progress/OUTBOX-PERSIST.md`, `lib/haruspex/docs/social-api.md`, `lib/haruspex/rust/src/peer/core/outbox/{mod.rs,tests.rs}`, `lib/haruspex/ts/src/peer/core/{core.ts,outbox.ts}`, `lib/haruspex/ts/src/peer/peer.test.ts`.
