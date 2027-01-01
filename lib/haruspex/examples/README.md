# hello haruspex examples

these examples show the same friend flow in three shells: `hello-pwa`, `hello-tauri`, and `hello-cli`. each opens a peer identity and uses the ready-made social panel or CLI commands to exchange friend requests over iroh. the Rust peer does not yet support profile editing, so that panel feature remains unavailable in Tauri.

## setup

from this directory, install the PWA and Tauri frontend dependencies:

```sh
make install
```

the Rust CLI and Tauri dependencies are resolved by Cargo on first run. use `make` with no target to list commands and defaults.

## run the demo

start two browser instances in separate terminals. the different ports have separate browser storage and create separate identities:

```sh
make pwa
make pwa PORT=5176
```

in each window, copy the displayed peer key, send a friend request from the other instance, and accept it. you can also use either desktop or CLI example as a peer:

```sh
make tauri NAME=nancy
make cli NAME=rollo
```

`make tauri NAME=alice` uses port 5174 if free and picks another free port otherwise; use a different `NAME` for each instance and optionally set `PORT` explicitly.

see each app's README for its identity and friend-request steps, [gaps](./GAPS.md) for verified slice status, and [library documentation](../docs/README.md) for current contracts.

## network smoke test

run `make smoke` to start the real PWA in two isolated headless Chromium contexts, connect over iroh, and check friendship, two-way chat with a legacy thread present, delivery, composer layout, and coded console warnings. it needs network access, the example and TypeScript dependencies, the built seal wasm package (`make seal-wasm`), and Playwright Chromium (`cd ../ts && npx playwright install chromium --only-shell`). set `SMOKE_PORT` if port 53627 is occupied. PR checks build the wasm package and run the same smoke.

the headless PWA run does not exercise hello-tauri's Rust peer, Tauri bridge, desktop shell, or persisted desktop data; those still require a desktop run.

`npm --prefix ../ts run test:desktop-ui` runs the desktop web uis headless in Chromium and WebKit (the engine of the macOS shell): for hello-tauri and necropolis it starts a fresh necropolis bridge peer (no cast name), goes through the first-run screens, and checks that the app's dialog shows its content. hello-tauri's `src/shell.ts` is swapped for the http bridge channel and Tauri's own ipc mocks, so no Tauri shell runs. it needs Playwright WebKit (`cd ../ts && npx playwright install webkit`).

## local data

`make clean-data NAME=sluggo` removes only the `sluggo` instance directories under `hello-tauri/.data` and `hello-cli/.data`. `make clean-data` removes those two data directories in full. both forms are destructive. browser IndexedDB identities are not affected.
