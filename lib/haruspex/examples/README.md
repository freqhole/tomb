# hello haruspex examples

these examples show the current haruspex identity and social UI surfaces. app ids match directory names; instance names such as `nancy` and `rollo` select separate local data directories and are not app ids or protocol kinds.

## setup

from this directory, install the three frontend dependency sets:

```sh
make install
```

the Rust CLI and Tauri dependencies are resolved by Cargo on first run. use `make` with no target to list commands and defaults.

## run

start the simple browser PWA on port 5173:

```sh
make pwa
```

start the all-in-one browser reference app on port 5175:

```sh
make haruspex
```

start the desktop app and standalone CLI in separate terminals:

```sh
make tauri
make cli
```

the Tauri frontend uses port 5174. concurrent Tauri instances share one strict-port Vite server; subsequent instances reuse it instead of selecting another port. override the browser PWA port with `make pwa PORT=5176` or the all-in-one app port with `make haruspex PORT=5176`. set `NAME` to select an instance, for example `make tauri NAME=rollo-2` or `make cli NAME=nancy`.

`hello-pwa` and `hello-tauri` provide a small identity, chat, and file interface. the send controls explain when delivery is unavailable instead of implying that text or files are sent. `hello-haruspex` is the all-in-one PWA and additionally shows supported hub, inbox, and access-request panels.

app registry entries are presentation metadata only: they do not grant permissions or create protocol kinds. browser identities are origin-local; using the same instance name or app id does not link browser and Tauri identities or sync their data.

## local data

`make clean-data NAME=sluggo` removes only the `sluggo` instance directories under `hello-tauri/.data` and `hello-cli/.data`. `make clean-data` removes those two data directories in full. both forms are destructive. browser IndexedDB identities are not affected.

