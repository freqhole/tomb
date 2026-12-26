# CHAT-SEAM progress

updated: 2026-12-26 15:16 -05:00

| card | status | last update |
| --- | --- | --- |
| CHAT-SEAM | done | seeded loopback bridge scenario and requested checks pass |

## assumptions

- the seam is testing-only and must preserve seeded production behavior.
- PEER-D owns peer core and bridge; reread those files before editing bootstrap.

## decisions needed

- none.

## hard problems

- none yet.

## reuse and files touched

- reuse `LoopbackNetwork::transport_for`, cast keys, `PeerBridge`, seeded bootstrap, and the real seal manager.
- TypeScript already injects `network.transportFor` into independently seeded bootstraps in `peer/bootstrap/world/seed.test.ts`; no matching transport seam is missing there.
- TypeScript's `seedBootstrap` also accepts `chat`, and its sealed scenario harness uses the real wasm manager; no TypeScript change is needed for transport or seal injection.
- `docs/progress/CHAT-SEAM.md`: tracking.
- `lib/haruspex/rust/src/peer/bootstrap/iroh.rs`: test-only transport injection; `PeerCore::open` already validates the transport key.
- `lib/haruspex/rust/src/testing/peer/mod.rs`: testing export.
- `lib/haruspex/rust/src/peer/bootstrap/iroh_tests.rs`: sealed end-to-end scenario and invalid transport cases.

## verification

- `cargo test -p haruspex --features test-utils,iroh,seal --lib peer::bootstrap`: pass, 17 tests including the sealed bridge scenario.
- `cargo test -p haruspex --features test-utils,iroh,seal --test bootstrap_scenarios`: pass, 10 tests.
- `cargo fmt -p haruspex -- --check`: pass.
- `cargo clippy -p haruspex --features test-utils,iroh,seal --all-targets`: pass without warnings.
- scoped diff whitespace: pass.
- transient failures from concurrent edits in `peer/core/devices/mod.rs` and `tests/peer_bridge.rs` cleared on retry; neither file was edited here.

## diff and hooks

- Rust: 153 lines added, none removed. the 21-line seam reuses existing startup and key validation; the rest exercises the real manager, bridge, wire payloads, and invalid inputs.
- simplify review removed a redundant cast-key validation in favor of `PeerCore::open`.
- testing-only hook: `testing::peer::open_bootstrap_with_transport` accepts `BootstrapOptions` and a transport such as `LoopbackNetwork::transport_for`; it requires a seeded memory bootstrap and is available with `test-utils,iroh`.
