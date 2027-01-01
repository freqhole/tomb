# hello-cli

`hello-cli` is a small persistent terminal peer. startup only checks for an existing identity;
without one, commands explain how to create or connect and leave the data directory untouched.

## first run

create an identity and choose the name other peers see:

```sh
cargo run --manifest-path lib/haruspex/examples/hello-cli/Cargo.toml -- init --name "first person"
```

omit `--name` to enter the name on stdin. add `--bio <text>` to set a bio. run `link` to show a
device-link offer and wait for an existing device. compare the words before accepting.

## commands

each command opens the saved identity, runs one operation and exits:

```sh
cargo run --manifest-path lib/haruspex/examples/hello-cli/Cargo.toml -- whoami
cargo run --manifest-path lib/haruspex/examples/hello-cli/Cargo.toml -- friends
cargo run --manifest-path lib/haruspex/examples/hello-cli/Cargo.toml -- add <peer-key> [message]
cargo run --manifest-path lib/haruspex/examples/hello-cli/Cargo.toml -- requests
cargo run --manifest-path lib/haruspex/examples/hello-cli/Cargo.toml -- accept <request-id>
cargo run --manifest-path lib/haruspex/examples/hello-cli/Cargo.toml -- decline <request-id>
cargo run --manifest-path lib/haruspex/examples/hello-cli/Cargo.toml -- profile show
```

`block`, `profile set name <text>`, `profile set bio <text>` and `watch` are available too.
`NAME` labels the default data directory (`default`); use `DATA=<dir>` with `make cli` for another
persistent instance. `make cli` runs `help` by default; use
`CLI_COMMAND='init --name "your name"'` to initialize. `make clean-data` removes example data so
the next launch shows first run again.
