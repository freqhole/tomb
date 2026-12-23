# hello-cli

`hello-cli` is a small interactive Rust peer tutorial. It stores one iroh device key, a social
database, and the relay queue in each instance's data directory. Choose your own `--display-name`;
it is separate from the local `--name` directory label.

## two local instances

Build and start one instance in each terminal, using separate directories:

```sh
cargo run --manifest-path lib/haruspex/examples/hello-cli/Cargo.toml -- \
  --name first --display-name "First Person" --data-dir "$HOME/.hello-cli/first"
cargo run --manifest-path lib/haruspex/examples/hello-cli/Cargo.toml -- \
  --name second --display-name "Second Person" --data-dir "$HOME/.hello-cli/second"
```

In the first terminal, run `whoami` and copy its peer key. In the second, run
`add <copied-key> <optional message>`. The first terminal receives the request while it is
running; use `requests`, then `accept <id>`. Run `friends` in either terminal to see the saved
name and current presence. `watch` prints snapshot changes until you type `stop`.
Use `profile show` to print the local profile, or `profile set name <text>` and
`profile set bio <text>` to update it.

The iroh key is stored per data directory; provide the display name when starting each instance.
Keep both terminals running during the exchange; `--data-dir` selects the exact directory, while
omitting it uses the example's `.data/<--name>` directory.

## with the pwa or tauri app

Keep the CLI open, then use the PWA or Tauri app's friend flow to add the key printed by
`whoami`. Accept the incoming request in the app. To initiate from the app instead, copy that
app's peer key into `add` in the CLI and accept the request with its displayed id.
