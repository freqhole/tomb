# EXAMPLES-MAKE progress

updated: 2026-12-26 15:08 -05:00

| card | status | last update |
| --- | --- | --- |
| EXAMPLES-MAKE | partial | both exchanges passed; updated Rust make target needs a live rerun |

## assumptions

- use distinct ports and cast members without stopping existing instances or clearing storage.
- live checks must report actual delivery separately from startup and bridge checks.

## decisions needed

- none.

## hard problems

- the updated Rust make target could not finish its build: other workspace Cargo commands held the build lock through both attempts. rerun the target when the lock clears.
- an existing sluggo browser tab remained connected after its Vite server stopped. the initially opened duplicate caused relay duplicate-endpoint warnings; navigated the duplicate away and reused the existing tab. do not run two tabs for the same cast member.

## reuse and files

- reuse the existing Vite `--bypass-lock` convention and Cargo's workspace binary selection.
- `lib/haruspex/examples/Makefile`: example targets.
- `docs/haruspex-chat-live.md`: checklist corrections and observed results.
- `docs/progress/EXAMPLES-MAKE.md`: tracking.

## verification in progress

- PWA target now uses the same Vite lock bypass as necropolis.
- Rust bridge target uses `cargo run` after its existing prebuild, so Cargo selects its own binary and target directory.
- Cargo workspace discovery confirmed the CLI belongs to the repository root workspace.
- initial dry-run commands were invoked from the repository root without `-C` and failed; rerun from the examples directory.
- PWA ports 5191 and 5192 both responded while running concurrently with an existing PWA on 5176. two fresh identities exchanged and accepted a friend request, then each received the other's exact chat message; both sent messages showed delivered.
- browser checks saw aborted relay/pkarr requests and relay rate-limit warnings, but PWA delivery succeeded. concurrent source updates caused Vite reloads during setup.
- web necropolis on port 5194 started and loaded sluggo, but duplicated the still-running existing tab; stopped the duplicate before the successful exchange.
- Rust-to-web diagnostic: ran the previously built workspace binary directly and a separate frontend on 5193, then used the existing sluggo tab. both peers came online, both composers were available, both exact messages arrived, and both senders showed delivered. the Rust panel reported that the connection did not report encryption status. this does not verify startup through the corrected make target or a fresh build.
- the existing workspace binary was newer than the CLI source, but another Cargo command can still change dependencies; no claim that it represents a fresh build.
- updated the PWA checklist for the current identity and friend-request controls, including **start conversation** when shown.
- Makefile diff: 2 lines added, 2 removed; no new helpers. `git diff --check` passed.
