# necropolis

necropolis runs the same in-memory cast through the web, desktop and terminal entry points. choose
one of `nancy`, `sluggo`, `fritzi` or `rollo` with `NAME`; the cast data is shared from
`rust/fixtures/world/world.json`. seeded keys are public demo keys, and no identity or app state is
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

## web ui on the rust peer

```sh
make -C lib/haruspex/examples necropolis-rust NAME=nancy [PORT=5173] [BRIDGE_PORT=7357]
```

this starts the seeded cli peer with `--serve-bridge <port> --token <token>`
(`haruspex::testing::serve_bridge`, loopback only) and the web dev server, then prints a url like
`http://127.0.0.1:5173/?bridge=http://127.0.0.1:7357&token=...`. with a `bridge` parameter the
web app talks to that rust peer through `createHttpChannel` from `@freqhole/haruspex/testing`
instead of opening its own peer, so the same ui runs on the rust peer without a desktop window.
run a second pair with other `NAME`, `PORT` and `BRIDGE_PORT` values to see two rust peers.

in dev (`vite serve`) every example resolves `@freqhole/haruspex/*` to `lib/haruspex/ts/src`
(`examples/haruspex-source.ts`), so library edits show up without `npm run build`; production
builds still use the package's `dist/`.

## desktop shell

all Tauri dependencies, permissions, configuration and bridge code live in `shell/`. update
Tauri versions there, or replace `shell/` with an Electron bridge and shell that exports the same
two-function channel while keeping the web app and Rust peer unchanged.
