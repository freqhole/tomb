# haruspex

everything auth for the freqhole world of apps: webauthn passkeys, knock access requests,
user identity with multi-device node ids, roles + groups, api keys + invite codes, an acl
evaluator, the friendz peer protocol (presence, gossip, friend requests), and lan discovery
over mdns/dns-sd (feature: augur) for finding/resolving nearby freqhole iroh endpoints
without a relay hop. rust crate `haruspex` + npm package `@freqhole/haruspex`.

## architecture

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

- each library owns its OWN sqlite db file (`haruspex.db`) - never tables inside a host
  app's db. cross-domain joins are an app concern (batch resolvers provided).
- apps extend the wire protocol with namespaced `AppExtension` messages (`myapp:thing`)
  without forking this repo.

## structure

```
rust/               crate: haruspex
  src/
    identity/       users, device node ids, attestation
    stores/         store traits + sqlite impls (identity, knock, friendz, groups, invites, credentials)
    acl/            evaluator: role grants, live groups, resource ancestry, RoleResolver seam
    knock/          knock lifecycle + KnockPolicy trait
    onboarding.rs   shared registration preparation over stores + an app account lookup seam
    onboarding/     staged passkey completion + an idempotent app account adapter
    webauthn/       ceremony handlers (feature: webauthn)
    protocol/       friendz messages, codec, FriendzService, gossip; iroh shell (feature: iroh)
    augur/          lan discovery over mdns/dns-sd (feature: augur) - see tomb's
                    docs/lan-mdns-discovery-plan.md for the full design
    sqlite/         pool open/migrations
    testing/        fixtures + fake stores (feature: test-utils)
  examples/         runnable walkthroughs (see below)
  fixtures/         committed protocol wire fixtures (shared with ts)
ts/                 npm: @freqhole/haruspex
  src/{identity,webauthn,knock,share,flows,protocol,permissions,state,solid,testing}
docs/               design notes specific to this repo
```

## rust: getting started

```rust
use haruspex::stores::IdentityStore;
use haruspex::testing::{identity_store, open_in_memory};

let pool = open_in_memory().await;           // or sqlite::open(path) in an app
let identities = identity_store(&pool);
let alice = identities.upsert_identity(/* Identity { .. } */).await?;
identities.add_device(/* DeviceNode { node_id, .. } */).await?;
```

features: `webauthn` (passkey ceremonies), `iroh` (friendz ProtocolHandler), `augur`
(lan discovery over mdns/dns-sd), `test-utils` (in-memory fixtures). default = none of
them - the core is dependency-light.

`onboarding::prepare_registration` validates an optional invite, resolves
account-link targets and prepares an identity. it does not admit a user,
redeem a code or complete registration; callers retain their service policy.
freqhole's HTTP/P2P adapters use this shared flow through a legacy account-ID
bridge. `InviteStore::redeem` separately consumes a code transactionally,
checking active status, expiry and quota at redemption time.

`onboarding::completion::finish_registration` verifies before activating.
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
they are not silently activated. clients do not yet retain failed finish
requests for a user-driven retry. abandoned preparation does not claim a username.

`ManagedGroupStore` extends the existing `GroupStore` with group-local
administration. creation adds the creator as a member/admin in one transaction;
only current active admins can add/remove members or promote/demote admins.
the last active admin cannot be removed/demoted. these operations share the
existing group/membership writes, and membership removal takes effect on the
next ACL evaluation. hosts still enforce authenticated callers and their
service admission policy, and fire revocation hooks for existing connections.
existing groups do not acquire guessed administrators during migration.

examples (each runnable, each a tiny tour):

```bash
cargo run --example identity-lifecycle --features test-utils   # identity + devices + attestation
cargo run --example acl-roles --features test-utils            # grants, groups, evaluator
cargo run --example role-backfill --features test-utils        # legacy role column -> grants
cargo run --example knock-exchange --features test-utils       # knock lifecycle + policy
cargo run --example two-peer-knock-iroh --features "iroh test-utils"  # real iroh, two endpoints
```

## ts: getting started

framework-free core subpaths; `solid-js` is an optional peer dep used only by `./solid`.

| subpath         | what                                                                         |
| --------------- | ---------------------------------------------------------------------------- |
| `./identity`    | P2PIdentity, idb store, cross-app resolution, web-locks leadership           |
| `./webauthn`    | credential codecs + transport-injected ceremony runners                      |
| `./knock`       | knock requester/responder state machines over idb stores                     |
| `./share`       | share-token codec + peer-address parsing/detection                           |
| `./flows`       | headless add-peer FSM (send(event) -> effects)                               |
| `./protocol`    | friendz zod schemas + codec + FriendzClient (fixture-validated against rust) |
| `./permissions` | role-hierarchy logic over an injected role table                             |
| `./state`       | peer-names, endpoint-control (framework-free singletons)                     |
| `./solid`       | solid-js components/signals (optional)                                       |
| `./testing`     | fixtures + fakes for consumer test suites                                    |

spume's auth form, reauthentication modal, and per-remote auth-status cache
use the shared `./solid` state primitives; markup, transport bindings and
remote-specific refresh policy stay in spume. `createReauthFlow` exposes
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
```

the crate owns its own sqlite db (`haruspex.db`); compiling needs no database (see
`rust/src/sqlite/mod.rs`). consumers today: tomb/grimoire (auth storage + evaluator),
tomb/spume (identity, webauthn), playlistz (knock, share), skein (friendz/peer stores) -
via path/git deps (rust) and `file:` deps (ts), no registry publishing yet.

see [docs/](docs/) for design notes; the canonical refactor plan lives in
tomb/docs/xl-refactor/.
