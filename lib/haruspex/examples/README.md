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

the Tauri frontend uses port 5174. concurrent Tauri instances share one strict-port Vite server; subsequent instances reuse it instead of selecting another port. set `NAME` to select an instance and its local data directory. see each app's README for its identity and friend-request steps, [gaps](./GAPS.md) for verified slice status, and [library documentation](../docs/README.md) for current contracts.

## network smoke test

run `make smoke` to start the real PWA in two isolated headless Chromium contexts, connect over iroh, and check friendship, two-way chat with a legacy thread present, delivery, composer layout, and coded console warnings. it needs network access, the example and TypeScript dependencies, the built seal wasm package (`make seal-wasm`), and Playwright Chromium (`cd ../ts && npx playwright install chromium --only-shell`). set `SMOKE_PORT` if port 53627 is occupied. PR checks build the wasm package and run the same smoke.

the headless PWA run does not exercise hello-tauri's Rust peer, Tauri bridge, desktop shell, or persisted desktop data; those still require a desktop run.

## local data

`make clean-data NAME=sluggo` removes only the `sluggo` instance directories under `hello-tauri/.data` and `hello-cli/.data`. `make clean-data` removes those two data directories in full. both forms are destructive. browser IndexedDB identities are not affected.
