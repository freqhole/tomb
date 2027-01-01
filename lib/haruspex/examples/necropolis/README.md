# necropolis

necropolis uses the same cast from [the shared world](../../rust/fixtures/world/world.json).
the web and desktop apps run as your own persisted identity by default: finish the first-run flow
once and the store is kept (browser storage for web, `.data/tauri` for the desktop shell). `NAME`
is optional; with it, the app runs as that seeded cast member with public keys and in-memory
state, as the single-peer bridge does. the terminal cast host uses separate identities with
persistent keys and stores.

run `make -C lib/haruspex/examples install` once to install the example frontends.

```sh
make -C lib/haruspex/examples necropolis-cli     # terminal 1: host the cast and the wall
make -C lib/haruspex/examples necropolis         # terminal 2: web app as you
make -C lib/haruspex/examples necropolis-tauri   # or the desktop shell as you
make -C lib/haruspex/examples necropolis NAME=sluggo
make -C lib/haruspex/examples necropolis-help
```

`PORT` changes the web dev server port, and `RUST_LOG` defaults to `info`. the web entry point
composes the Haruspex first-run flow and social
panel directly; the desktop shell uses the generic `call`/`onEvent` bridge to the Rust
`PeerBridge`.

## the wall

the registered app ID and name are both `necropolis`. `wall` is the painting feature,
not an alternate app ID.

**existing pre-release profiles:** this rename is not an in-place upgrade. grants, joined-app
records, invites and local app consent for `wall` do not carry over to `necropolis`; the rename
does not rewrite or delete those records. if you still need that access, keep the old checkout
and its stores together rather than starting the renamed example against them. to try the
rename, use a separate browser profile and set aside any existing cast and desktop stores
before starting fresh. the host must grant access or issue new invites. the cast reset below
is optional and destructive, not a migration.

the wall is the page. the toolbar holds the wall name and your role (viewer, member or admin),
the controls your role allows (color and painting for members, clear, restore logo and renaming
for admins, share where permitted) and the Haruspex avatar, which opens the social panel.
a viewer sees the board read-only.

the cast host writes the friend links of the cast and of the `necropolis` app peer to
`.data/cast/links.json` (gitignored), with the app link at `apps.necropolis.link`. the web dev
server serves it as `/cast-links.json`. the first
time an identity sees it, the app connects to the cast's wall automatically ("connecting to the
cast's wall..." shows in the toolbar) and remembers that it tried; afterwards **connect to the
cast's wall** and a pasted wall link (a friend link or bare node ID) stay available, and
**disconnect** forgets the wall. connecting sends a friend request to the wall peer and an
app-qualified knock for access; the wall opens once the authority admits you. a viewer's role
badge explains that an admin grants paint access. open `?wall=viewer`, `?wall=member` or
`?wall=admin` for a local-only wall without a peer.

## friend the terminal cast

```sh
make -C lib/haruspex/examples necropolis-cli
make -C lib/haruspex/examples necropolis-cli CAST=nancy,sluggo OWNER='<pwa peer key>,<tauri peer key>'
make -C lib/haruspex/examples necropolis-cli OWNER=any
```

the first command hosts the whole cast. the second selects a subset and authorizes both hello
identities to steer owner-only bots. copy the full peer ID from each profile; `OWNER` accepts one
key or a comma-separated list. supplying a list replaces the saved set in `.data/cast/owner`;
omit `OWNER` to reuse it. listed keys are also seeded as wall admins, as with a single key.
`OWNER=any` lets anyone who friends a bot use its enabled commands for that run only. it prints
a local-testing warning, leaves the saved set alone, and does not grant wall admin access to other
peers. stop the first host before starting another with the same data.
the equivalent direct command is `necropolis cast-links --cast nancy,sluggo --owner '<key1>,<key2>'`
(or `cargo run --manifest-path lib/haruspex/examples/necropolis/cli/Cargo.toml -- cast-links` for the full cast).
`cast-links` prints the name, prefixed iroh node ID, and friend link of each member and keeps hosting until
you press Ctrl-C. it lists the separate `necropolis` app peer under `apps`, even in a subset
run. the wall peer has its own persistent endpoint and no persona.

in either hello-pwa or hello-tauri, finish first-run setup, then choose **friends → add people →
add a friend**. paste the entire `friend link` value (`ed25519-v1:…`) into **their id** and choose
**send request**. this link is the copyable peer ID accepted by both apps, not a browser URL; do not
paste the bare node ID. nancy accepts and replies in chat. with the owner configured, send `/help`
or `/mode cycle` once encrypted chat is ready; try `got a minute?` for a scripted reply.
`/offline 10s` closes nancy's endpoint
until the timer expires; `/online` can be sent when the bot is reachable. restarting the host or
reopening an endpoint restores runtime persona defaults but keeps friendships and chat history.
wall commands depend on the wall integration registering its actions.
use `necropolis` as the app argument to `/redeem-invite <authority> <app> <code>` and
`/ask-access <authority> <app>`. the feature command remains `/share-wall`.
configured owners can also use `/link-device <bot> <device>` to add a device through the real
two-sided compare-and-confirm ceremony, `/devices <bot>` to list signed device keys and status,
and `/remove-device <bot> <device>` to remove an active device. device labels remain private
and are not shown by `/devices`; linking does not pre-register a device or accept a typed device
key.

to check owner permissions, try `/help` from both listed hello identities and from an unlisted
friend. only the listed identities should get nancy's command list. restart with `OWNER=any`
and retry from the unlisted friend; then restart without `OWNER` and verify it is refused again.

## persona command checklist

- send a message containing the whole word `help` (for example, `could you help me?`) and verify
  nancy returns her help text; `helpful` alone should not trigger it.
- check `/who`, `/requests`, and `/state` for cast modes, request policy, pending requests, next
  answer, and request counts.
- create a pending request for fritzi, then from an owner send nancy `/cast fritzi approve all`;
  verify the request is accepted. try an unknown member and a command outside fritzi's whitelist.
- from a non-owner, verify a refused command includes that sender's peer key and the
  `OWNER=<your key>` startup hint.
- try `/share-wall` before an app action is registered and verify nancy says sharing is not
  available yet rather than remaining silent.

the host stores data at `.data/cast/`, with the wall peer under `.data/cast/apps/wall/`.
to regenerate identities, stop the host and run
`make -C lib/haruspex/examples necropolis-cast-reset`. this also removes the stored owner and
cast history; old friend links will no longer reach the cast.

## smoke test

with the example frontends and Playwright Chromium installed, run the live mixed-runtime check
from the repository root:

```sh
cargo test --locked -p necropolis-cli full_cast_with_hello_pwa -- --ignored --nocapture
```

this hosts the full shared roster (16 bots) and the separate wall peer in fresh test stores,
then opens two hello PWA identities in isolated browser contexts. the PWA peers friend Nancy
and Butch and send sealed commands; Nancy reports the full roster and forwards `/state`
to a generated neighbor. the test uses public iroh relays and leaves the regular cast stores alone.

run `bash lib/haruspex/examples/necropolis/smoke.sh` to start nancy and sluggo web instances and
the rollo cli. open both printed URLs in separate browser tabs. the cli prints its seeded friend
and online state every three seconds; the web panels show the other seeded friends. when local
networking is unavailable, the cast members still start with their seeded relationships and show
them offline. set `NANCY_PORT` or `SLUGGO_PORT` if the default ports are occupied. the script is
manual and is not part of CI.

## relay hub

necropolis can run as a relay hub for one app id, in its own process apart from any app host:

```sh
make -C lib/haruspex/examples necropolis-hub HUB_APP=necropolis-hub
# or: cargo run -p necropolis-cli -- relay-hub --app necropolis-hub [--data dir] [--owner key]
```

it prints one json line, `{relayHub, link, node, invite, data}`, then holds until ctrl-c. data
defaults to `.data/hubs/<app>`. anyone who redeems the invite joins the app, and the hub becomes
their relay hub for it: it holds sealed messages for members who are away, and sealed join
requests for an app host that is away. a second hub is the same command with another
`HUB_APP` (or `--app`), or with another `HUB_DATA` (or `--data`) for a second instance of the
same app.

the live check spawns the hub and proves both holds with three in-process members:

```sh
cargo test -p necropolis-cli --test relay_hub -- --ignored --nocapture
```

## web ui on the rust peer

```sh
make -C lib/haruspex/examples necropolis-rust [NAME=nancy] [PORT=5173] [BRIDGE_PORT=7357]
```

this starts the cli peer with `[name] --serve-bridge <port> --token <token>`
(`haruspex::testing::serve_bridge`, loopback only) and the web dev server, then prints a url like
`http://127.0.0.1:5173/?bridge=http://127.0.0.1:7357&token=...`. with a `NAME` the peer is that
seeded cast member in memory; without one it is a fresh identity in a new directory under
`.data/dev-bridge/` (removed on ctrl-c), so the web app starts with the first-run screens. the cli
prints one json line with the bridge url and token (`--serve-bridge 0` picks a free port). with a `bridge` parameter the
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
