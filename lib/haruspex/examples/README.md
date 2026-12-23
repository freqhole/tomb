# hello haruspex examples

the target collection is three apps: `hello-pwa`, `hello-tauri`, and `hello-cli`. `hello-pwa` is the one browser implementation, usable as a website or installed PWA. the earlier `hello-haruspex` source remains in the checkout but is not a separate target; `make haruspex` is an alias for `make pwa`.

## setup

from this directory, install the PWA and Tauri frontend dependencies:

```sh
make install
```

the Rust CLI and Tauri dependencies are resolved by Cargo on first run. use `make` with no target to list commands and defaults.

## run

start the browser app on port 5173:

```sh
make pwa
```

start the desktop app and standalone CLI in separate terminals:

```sh
make tauri
make cli
```

the Tauri frontend uses port 5174. concurrent Tauri instances share one strict-port Vite server; subsequent instances reuse it instead of selecting another port. override the browser port with `make pwa PORT=5176`. set `NAME` to select an instance, for example `make tauri NAME=rollo-2` or `make cli NAME=nancy`.

these are scaffolds, not the finished peer demo. the PWA and Tauri show local identities; their chat controls are disabled and they do not transfer files. the CLI can list saved friends and inbox items, but cannot exchange chat or files. general file transfer is parked for reliquary; profile images travel inline, with the 1,474,560-byte target tracked by AVATAR-1. see [gaps](./GAPS.md) for verified slice status and [library documentation](../docs/README.md) for current contracts.

## local data

`make clean-data NAME=sluggo` removes only the `sluggo` instance directories under `hello-tauri/.data` and `hello-cli/.data`. `make clean-data` removes those two data directories in full. both forms are destructive. browser IndexedDB identities are not affected.
