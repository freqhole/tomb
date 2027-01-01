# live sealed chat checklist

run commands from `lib/haruspex/examples` in separate terminals. install the example dependencies
with `make install` first. keep each peer running until the exchange is complete. these checks
use real networking; allow time for discovery and do not treat a queued message as delivered.
necropolis uses public demo keys and in-memory state, so do not run two instances of the same
cast member at once, including browser tabs left open after their Vite server stops.

## recorded results

| pair | result |
| --- | --- |
| hello-tauri and hello-pwa | owner verified before this run |
| two necropolis Rust peers | passed headless on real iroh transport on 2026-12-26; messages received in both directions |
| two hello-pwa peers | passed on 2026-12-26: both messages delivered after a friend request |
| necropolis Rust and web | passed both directions with the existing workspace binary and an existing web peer on 2026-12-26; the updated make target still needs a retest after the shared Cargo lock clears |

the two multi-device scenarios are deferred to the ORDER cards; they are not prerequisites for
the 1:1 checks below. see `progress/CHAT-LIVE.md` for evidence and follow-up cards.

## headless: necropolis Rust to Rust

- [ ] from the repository root, run:

  ```sh
  cargo run --manifest-path lib/haruspex/examples/necropolis/cli/Cargo.toml -- --chat-scenario
  ```

- [ ] expect `nancy and sluggo are online over iroh`, both `hello ...: received` lines, and
  `sealed chat scenario passed in both directions`. the peers are seeded friends; no request or
  manual ticket exchange is needed. a timeout or nonzero exit is a failure, not a pass.

## hello-pwa to hello-pwa

- [ ] start `make pwa` and `make pwa PORT=5176`; open the two printed local URLs in separate
  tabs. different ports have separate browser storage.
- [ ] on each first run, choose **create an identity**, enter a distinct display
  name, choose **continue**, allow friend requests, choose **create identity**, and finish setup.
  existing identities can be used instead; do not clear site data unless you intend to delete them.
- [ ] on the first peer, open **profile** and choose **copy peer id**. on the second, choose
  **add people** > **add a friend** (or **add friend**), paste the first peer's id into
  **their id**, and choose **send request**.
  on the first, open **notifications**, review and **accept** the request. confirm each appears
  in the other's friends list.
- [ ] open the other friend in each panel; choose **start conversation** if shown. enter a
  distinct message in **message** and choose **send**; confirm the exact text appears on the
  other peer. send a different reply and confirm it appears on the first. check that neither
  remains queued.

## necropolis Rust to web

- [ ] start `make necropolis-rust NAME=nancy PORT=5173 BRIDGE_PORT=7357` and open the
  complete URL printed by the command, including its bridge and token parameters. keep the token
  private; the bridge is for local development only.
- [ ] start `make necropolis NAME=sluggo PORT=5176` and open its printed URL in another tab.
  nancy and sluggo are already friends; do not send a new friend request.
- [ ] in each friends list, expand **offline** if necessary, select the other person, and wait
  for discovery. in nancy's Rust-backed panel, send a distinct message; confirm it appears in
  sluggo's web panel. send a different reply and confirm it appears in nancy's panel.
- [ ] expect both composers to be available and both messages to leave the queued state.

## hello-tauri to hello-pwa

- [ ] start `make tauri NAME=chat-live` and `make pwa PORT=5176` in separate terminals.
  open the printed PWA URL. finish first-run setup on either peer if needed.
- [ ] if they are not already friends, copy the peer id from one peer's **profile**, use
  **add people** > **add a friend** (or **add friend**) on the other, paste it into **their id**,
  choose **send request**, and accept in **notifications**. confirm both friends lists contain
  the other peer.
- [ ] open the friend's conversation on both sides, send a distinct message in each direction,
  and confirm each exact message appears on the other side and is no longer queued.

## evidence on failure

- [ ] record the pair, time, exact commands, visible status, and which side sent or received.
- [ ] retain the relevant terminal output (`RUST_LOG` defaults to `debug` in the make targets)
  and browser developer-console errors. redact bridge tokens and other private data before sharing.
- [ ] record a follow-up card in `progress/CHAT-LIVE.md`; do not replace failed delivery with a
  manually seeded message or ticket.
