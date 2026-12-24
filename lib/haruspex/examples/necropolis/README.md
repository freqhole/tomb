# necropolis

necropolis runs the same in-memory cast through the web, desktop and terminal entry points. choose
one of `nancy`, `sluggo`, `fritzi` or `rollo` with `NAME`; the cast data is shared from
`rust/fixtures/world/cast.json`. seeded keys are public demo keys, and no identity or app state is
written to disk.

run `make -C lib/haruspex/examples install` once to install the example frontends.

```sh
make -C lib/haruspex/examples necropolis NAME=sluggo
make -C lib/haruspex/examples necropolis-tauri NAME=nancy
make -C lib/haruspex/examples necropolis-cli NAME=rollo
make -C lib/haruspex/examples necropolis-help
```

`PORT` changes the web dev server port, and `RUST_LOG` defaults to `debug`. an unknown cast name
shows the available names. the web entry point composes the Haruspex first-run flow and social
panel directly; the desktop shell uses the generic `call`/`onEvent` bridge to the Rust
`PeerBridge`.

## smoke test

run `bash lib/haruspex/examples/necropolis/smoke.sh` to start nancy and sluggo web instances and
the rollo cli. open both printed URLs in separate browser tabs. the cli prints its seeded friend
and online state every three seconds; the web panels show the other seeded friends. when local
networking is unavailable, the cast members still start with their seeded relationships and show
them offline. set `NANCY_PORT` or `SLUGGO_PORT` if the default ports are occupied. the script is
manual and is not part of CI.

## desktop shell

all Tauri dependencies, permissions, configuration and bridge code live in `shell/`. update
Tauri versions there, or replace `shell/` with an Electron bridge and shell that exports the same
two-function channel while keeping the web app and Rust peer unchanged.
