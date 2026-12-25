# haruspex

everything auth for the freqhole world of apps: webauthn passkeys, knock access requests,
user identity with multi-device node ids, roles + groups, api keys + invite codes, an acl
evaluator, the friendz peer protocol (presence, gossip, friend requests), and lan discovery
over mdns/dns-sd (feature: augur) for finding/resolving nearby freqhole iroh endpoints
without a relay hop. rust crate `haruspex` + npm package `@freqhole/haruspex`.

## architecture

[protocol notes](docs/README.md) describe current behavior. the
[roadmap](../../docs/interoperability-roadmap.md) tracks proposed identity,
access and replication designs.

the target is a distributed collection of lychgate instances: each has its own
identity and bootstrapped root administrator, and negotiates trust and sharing
with peers. an app can host a lychgate or use one; no central server is required.
lychgate federation and trust negotiation are not yet implemented.

protocol logic is transport-agnostic: it takes (caller identity, message) and returns
responses. iroh p2p, http, or ipc bindings are thin shells around the same core. this is a
decentralized, peer-to-peer system - peers talk to peers; some are always-on, some ephemeral.

```mermaid
graph LR
    subgraph apps
        A[your app + policy glue]
    end
    subgraph haruspex core
        S[stores: identity / knock / friendz /<br/>groups / invites / credentials]
        E[acl evaluator:<br/>role grants + live groups]
        P[friendz protocol:<br/>dispatch + gossip + presence]
        W[webauthn ceremonies<br/>+ ChallengeStore]
    end
    T1[iroh ProtocolHandler] --- P
    T2[http / ipc / anything] --- P
    A --> S & E & P & W
    S --- DB[(haruspex.db<br/>own sqlite file)]
```

- identity data uses `haruspex.db`; the pending-remote adapter also supports a
  host's existing `remotez` table. cross-domain joins are an app concern.
- apps extend the wire protocol with namespaced `AppExtension` messages (`myapp:thing`)
  without forking this repo.

## structure

```
rust/               crate: haruspex
  src/
    identity/       identities, devices, attestation and storage
    acl/            grants, evaluation and storage
    challenge/      single-use challenge storage
    credential/     credential storage
    friend/         friend relationships and storage
    group/          group membership, administration and storage
    invite/         invitation policy, codes and storage
    knock/          knock lifecycle, policies and storage
    pending_remote/ pending connections and the host SQLite adapter
    profile/        peer profiles and storage
    registration/   preparation and staged passkey completion
    wordlist/       generation, loading and validation
    webauthn/       ceremony handlers (feature: webauthn)
    protocol/       friendz messages, codec, FriendzService, gossip; iroh shell (feature: iroh)
    augur/          lan discovery over mdns/dns-sd (feature: augur) - see tomb's
                    docs/lan-mdns-discovery-plan.md for the full design
    sqlite/         pool opening and migrations
    testing/        fixtures + fake stores (feature: test-utils)
  examples/         runnable walkthroughs (see below)
  fixtures/         committed protocol wire fixtures (shared with ts)
ts/                 npm: @freqhole/haruspex
  src/{api,admin,identity,webauthn,knock,share,flows,lychgate,protocol,permissions,state,solid,testing}
  www/              thin PWA composition; no spume imports or separate package
docs/               current protocol and API notes
```

## rust: getting started

```rust
use haruspex::identity::IdentityStore;
use haruspex::testing::{identity_store, open_in_memory};

let pool = open_in_memory().await;           // or sqlite::open(path) in an app
let identities = identity_store(&pool);
let alice = identities.upsert_identity(/* Identity { .. } */).await?;
// the caller must authorize the link and verify device control first.
identities.add_device(/* DeviceNode { node_id, .. } */).await?;
```

features: `webauthn` (passkey ceremonies), `iroh` (friendz ProtocolHandler), `augur`
(lan discovery over mdns/dns-sd), `test-utils` (in-memory fixtures). default = none of
them - the core is dependency-light.

`haruspex::api` provides `Caller`, `AccountView`, response envelopes, guards,
admin handlers and `wire::register_types` for shared API schemas. the
`invite::PairingDesk` validates player pairing codes, resolves or creates
accounts and links devices through injected stores.

`registration::prepare_registration` validates an optional invite, resolves
account-link targets and prepares an identity. it does not admit a user,
redeem a code or complete registration; callers retain their service policy.
freqhole's HTTP/P2P adapters use this shared flow through a legacy account-ID
bridge. `InviteStore::redeem` separately consumes a code transactionally,
checking active status, expiry and quota at redemption time.
`SqliteInviteStore::redeem_account_link` verifies the active target and can
commit a device link with redemption; the caller must authenticate the node
and authorize the link.

`registration::completion::finish_registration` verifies before activating.
verified responses are staged in `haruspex.db`, outside the login credential
store. an app prepares its account idempotently; then `SqliteRegistrationStore`
atomically claims the username, consumes the invite, activates the passkey and
links any transport-authenticated device. failed activation leaves no new usable passkey
or device. a retry must carry the same response, origin, nonce and device within
the original completion window; successful completion cannot be replayed.

grimoire reserves its legacy user ID during preparation, so retrying account
creation cannot claim somebody else's username or create a second account.
its app database is still separate: an account row may precede activation,
but completion can resume after either database restarts. expired or
permanently rejected partial accounts need an explicit repair/recovery flow;
they are not silently activated. clients retain an uncertain finish request in
memory for a user-driven retry without another credential prompt. closing the
flow discards it; expiry never extends. a lost successful response can require
sign-in instead. abandoned preparation does not claim a username.

`ManagedGroupStore` extends the existing `GroupStore` with group-local
administration. creation adds the creator as a member/admin in one transaction;
only current active admins can add/remove members or promote/demote admins.
member-list reads use the same checked `members_as` boundary.
the last active admin cannot be removed/demoted. these operations share the
existing group/membership writes, and membership removal takes effect on the
next ACL evaluation. hosts still enforce authenticated callers and their
service admission policy, and fire revocation hooks for existing connections.
existing groups do not acquire guessed administrators during migration.

examples (each runnable, each a tiny tour):

```bash
cargo run --example identity-lifecycle --features test-utils   # identity + signature limits
cargo run --example acl-roles --features test-utils            # grants, groups, evaluator
cargo run --example role-backfill --features test-utils        # legacy role column -> grants
cargo run --example knock-exchange --features test-utils       # knock outcome, not an ACL grant
cargo run --example two-peer-knock-iroh --features "iroh test-utils"  # real iroh, two endpoints
cargo run -p haruspex --example account-lychgate --features webauthn     # local account/group HTTP example
```

## account website

from the tomb root:

```bash
make -C lib/haruspex www-dev
make -C lib/haruspex www-build
cargo run -p haruspex --example account-lychgate --features webauthn
```

open `http://localhost:4176` and add `http://localhost:4177` as a lychgate.
the example persists accounts, groups and sessions in `data/haruspex-example/`.
it binds only to loopback, accepts the configured localhost website origin and
uses development cookies; it is not a production deployment. `--origin`,
`--port`, `--locale` and `--data-dir` configure it. `--web-dir` can serve a built shell.

the website is just shared lychgate selection, account state, auth and group
components wired together. only lychgate addresses enter its dedicated IndexedDB
directory; there is no localStorage adapter. HTTP uses
credentialed `/api/` requests with validated JSON contracts; iroh targets are
recognized but need an injected adapter and visibly fail without one.

deploy `ts/dist-www/` to any static host, including Cloudflare. set
`VITE_HARUSPEX_HUB` at build time for an initial lychgate and `HARUSPEX_WWW_BASE`
for a subpath (leading/trailing `/`). the production service worker caches
only the public shell, never account/API responses. HTTPS hosts need an
appropriate HTTP adapter, trusted-origin/CORS and cookie policy; cross-site
cookies may be blocked by browsers. localhost passkeys do not transfer to a
different relying-party domain. email providers, device-key proof and
federation are not implemented by this example.

`www/style.css` uses plain HTML selectors and overridable color variables,
with light/dark system preference and magenta accents. shared components
import no stylesheet; apps can replace their presentation or inject styled
auth controls. spume includes the shared Solid output in its Tailwind scan.
the website itself does not require Tailwind or a theme-switcher component.

`www/main.tsx` only boots the site. `www/site.config.ts` selects localization,
storage, transports, component replacements and optional CSS token overrides;
defaults reuse shared components. `www/sw.template.js` holds the worker code; the build
only supplies its public asset list and cache version.

### shared Fluent localization

`rust/i18n/en-US/haruspex.ftl` is the shared source for site, auth, lychgate and group
copy. `cd ts && npm run generate:i18n` generates TS resources, message keys and
required argument names; builds run it automatically. generated files are not
edited by hand. values accept strings/numbers; these are message contracts,
not domain schemas. generation rejects message/term references until their
argument dependencies are supported, rather than emitting incomplete types.

site config selects the locale and catalogs; append FTL fragments to override
branding or other copy without forking shared views. missing messages use the
configured fallback locale (English by default); malformed resources and
formatting failures throw explicitly. shared views accept `UiTranslator`, not
Fluent types, and keep English defaults for existing consumers such as spume.

the Rust example embeds the same catalog, including debug builds, using
dev-only `i18n-embed`, `rust-embed` and `i18n-embed-fl`. `fl!` checks message IDs
and arguments at compile time. localization stays out of auth/ACL business
logic. structured error-code/argument translation is still a separate slice;
do not translate errors by matching prose.

## ts: getting started

framework-free core subpaths; `solid-js` is an optional peer dependency for the
`./solid` subpaths.

| subpath         | what                                                                         |
| --------------- | ---------------------------------------------------------------------------- |
| `./api`         | generated API types and zod schemas                                          |
| `./admin`       | transport-injected account, device, invite and knock operations              |
| `./identity`    | P2PIdentity, idb store, cross-app resolution, web-locks leadership           |
| `./webauthn`    | credential codecs + transport-injected ceremony runners                      |
| `./knock`       | knock requester/responder state machines over idb stores                     |
| `./share`       | share-token codec + peer-address parsing/detection                           |
| `./flows`       | add-peer state machine and saved/pending connection IndexedDB storage        |
| `./lychgate`    | validated lychgate targets/contracts + injected clients and HTTP adapter      |
| `./i18n`        | provider-neutral translator types, generated Fluent contracts and adapter    |
| `./protocol`    | friendz zod schemas + codec + FriendzClient (fixture-validated against rust) |
| `./permissions` | role-hierarchy logic over an injected role table                             |
| `./state`       | peer-names, endpoint-control (framework-free singletons)                     |
| `./solid`       | headless solid-js state and hooks (optional)                                  |
| `./solid/views` | solid-js JSX components (optional)                                           |
| `./solid/ui`    | styled Solid components for people, friends, access, connections and inbox  |
| `./solid/ui/accounts` | styled auth form, lychgate selector and lychgate account panel          |
| `./theme.css`   | shared stylesheet for both styled Solid entrypoints                           |
| `./testing`     | browser-safe fixtures + fakes for consumer test suites and stories           |
| `./testing/vitest` | vitest webauthn and endpoint doubles, protocol fixture loaders, fake IndexedDB harness (node only) |

the registration methods on `peer.apps`, `createRemotePeer(...).apps`, and
Rust `PeerCore::apps()` do not grant access. `register` seeds defaults without
replacing stored edits; `list` returns live registrations sorted by id.
`update` applies the patch atomically: omitted fields stay unchanged, a blank
description clears it, and a null icon clears it. `remove` is idempotent and
leaves inbox items and mute state alone. writes notify subscribers after
commit; no-op registration and removal do not. the bridge carries app results
inside its transport reply (`invalid_app`, `not_found`, or `failed` on refusal).
omitted visibility defaults to `public`; `invite_only` registrations stay out
of direct friend-request app hints and their unverified previews. the remote
peer confirms bridge support before writing explicit visibility. neither
registrations nor request hints establish current access.

local TypeScript peers also expose `apps.request/grant/decline/revoke` for
consent and `peer.as(app)` for guarded dataset and extension operations.
the trusted host supplies the app id and, for extension data, the optional
`extensions` reader/writer and registry. unlisted apps prompt by default.
consent requests are local to the running peer; grants persist in its social
store. subscribe and read `snapshot.access` to render requests and grants.

provide the existing identity-scoped `knockStore` to enable `peer.access.knock`
and `respondToKnock`. direct friend knocks support browse/account acceptance,
denial, local ignore, and reconnect checks; they also appear in the inbox.
`settings.update({ knocks: ... })` defaults to `friends`; `off` drops requests.
`anyone` is stored but still admits only friends until a signed stranger
knock is specified. resource acceptance is unavailable without a TypeScript
ACL store, and privileged grants are refused. no relay, bridge, or remote
route is added.

the Rust and TypeScript `peer.shares` facades filter active shares by app and
read state, and use the inbox's read and dismiss state. restored shares are read.
use `peer.inbox.act(id, "open")` to obtain the opaque payload reference; the
host must validate it before opening. `snapshot.shares` counts active and
unread shares. headless intake accepts authenticated active friends and
publishes through the inbox. the Rust bridge and `createRemotePeer` expose
list and state changes, snapshot counts, and send validation, but not intake.
`send` validates friends, locally owned group
rosters and the lower of `SocialLimits.shares` and the existing share cap
(50), then returns `unreachable` without enqueueing: no direct share route
is negotiated yet, and held delivery needs a sealed relay path.

import `HxAuthForm`, `HxLychgateSelector`, `HxLychgateAccountPanel` and their prop types
from `@freqhole/haruspex/solid/ui/accounts` rather than `./solid/ui`.
both styled entrypoints are client-only and use `@freqhole/haruspex/theme.css`.

use `HxPresentationCard` from `./solid/ui` for person, lychgate and group
summaries. its `PresentationCard` model carries `name`, `bio`, `picture` and
`accent`; the component also accepts an optional translated `kindLabel`.
pictures are validated inline avatars, not fetched image or blob references.
pass the picture to `ProfileView` as `profile.picture`, the group bio to
`GroupDetailView` as `bio`, and the group card to `GroupDirectoryView` as `group`.
lychgate selectors can accept presentation data for each target; otherwise
they display its address.

API, record, and social schemas are generated from Rust into their respective
`ts/src/*/codegen/` directories. from `lib/haruspex`, run `make schemas` to
regenerate them or `make schemas-check` to check for drift without writing.
from `ts/`, use `npm run generate:schemas` or `npm run check:schemas`.
these are development commands; consumers of the published TypeScript package
do not need Rust or Freqhole. do not edit generated schemas by hand.

spume's auth form, reauthentication modal, and per-remote auth-status cache
use shared `./solid` state and `./solid/views` presentation; spume supplies its
styled fields/buttons, transport bindings and remote-specific refresh policy.
its add-remote modal uses `createAddPeer` for reactive lifecycle/cleanup and
`PendingConnections` for pending-list presentation. the framework-free
`createAddPeerFlow` also offers `subscribe(listener)` with an unsubscribe
function; changed states include intermediate async transitions, not just
completed dispatches. the Solid owner disposes its runner and timers.
completion reports success before closing can unmount that owner.
target changes, close and back discard obsolete results and dismiss timers;
cancellation does not undo storage/network operations already committed.
pending presentation imports no stylesheet: `classes` and `Image` are injected,
while selection, retry and backend choice stay in the app.

`AuthFormView` keeps its layout without the battery theme, accepts the same
component slots and caller class, and uses `hx-auth-view` classes and `--hx-*`
tokens for shared presentation.
`KnockRequestFields` likewise supplies translatable, style-injected access
request inputs; the host owns form submission and peer policy.
`PeerServerSummary` presents the peer's name, description and version; the host
supplies its image and styles.
`InboxPanel` and `HxInboxPanel` use English panel labels by default; like every
component, they read text through `useT()`, so a `UiI18nProvider` localizes
them. hosts can set `loading` or supply a
display-ready `error` string; loading takes precedence and neither state shows
card actions. the host continues to own inbox data and action handling.
`createPendingConnectionSchema` runs during a host-owned IndexedDB upgrade;
`createPendingConnectionStore` uses that database and its existing
`pending_remotes` records in place. the host supplies the database connection,
store name and ID generator, and remains responsible for closing the connection.
`createSavedConnectionSchema` and `createSavedConnectionStore` similarly adopt
an existing host store. the host supplies its record parser; active-connection
updates preserve extra fields and commit together. charnel continues to use
its SQLite backend instead.
`createPeerTrustSchema` and `createIdbPeerTrustStore` adopt the host's existing
browser peer/user stores. the host supplies the database and record factories;
trust and removal update both stores atomically and retain host-owned fields.
matching names do not link new peers. these local records do not prove device
ownership, and existing multi-node links are not verified by the store.
charnel's user administration uses `createUserAdmin` with a target-bound
transport adapter. it owns loading and mutations for users, peers, knocks and
invites, discards late results after a target change, and exposes failures to
the view. confirmation dialogs and styling remain in the app.
run `npm run test:coverage` from `ts/` for the HTML, LCOV and JSON coverage
reports in `ts/coverage/`; PR CI uploads the same reports. rendered component
tests run alongside the framework-free tests.
`createReauthFlow` exposes
`onError` for consumer logging while retaining a user-visible error.

```ts
import {
  resolveIdentity,
  createIdbIdentityStore,
} from "@freqhole/haruspex/identity";
import { sendKnock, createIdbKnockStore } from "@freqhole/haruspex/knock";
// stores get their OWN idb database name - never your app's main db
```

## developer quick start

```bash
# rust
cargo test --workspace --all-features
cargo fmt --all --check && cargo clippy --workspace --all-targets

# ts
cd ts && npm i
npm run typecheck && npm test && npm run build
npm run lint && npm run lint:circular
```

the crate owns its own sqlite db (`haruspex.db`); compiling needs no database (see
`rust/src/sqlite/mod.rs`). consumers today: tomb/grimoire (auth storage + evaluator),
tomb/spume (identity, webauthn), playlistz (knock, share), skein (friendz/peer stores) -
via path/git deps (rust) and `file:` deps (ts), no registry publishing yet.

see [docs/](docs/) for design notes; the canonical refactor plan lives in
tomb/docs/xl-refactor/.
