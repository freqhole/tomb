# haruspex (rust crate)

freqhole auth domain logic: identity, devices, roles/groups, acl evaluation,
webauthn ceremonies, knock protocol, friendz peer protocol. see the repo root README and the
xl-refactor phase 4 doc for the design.

no functional code yet (phase 0 skeleton).

## local dev database

this crate uses sqlx's runtime-checked query api (`query`/`query_as`/`query_scalar`), never
the compile-time `query!`/`query_as!` macros - see the doc comment on `rust/src/sqlite/mod.rs`
for why. compiling the crate needs no database and no `DATABASE_URL` at all.

a real sqlite db is still needed at runtime to run tests, examples, or anything else that
actually connects to a database (this crate owns its own db file, `haruspex.db`, separate from
grimoire's `grimoire.db` and reliquary's `reliquary.db`):

```bash
# one-time: create + migrate a local dev db
make db-setup

# or by hand:
export DATABASE_URL="sqlite:$(pwd)/haruspex.db"
cargo sqlx database create
cargo sqlx migrate run --source rust/migrations
```

migrations live under `rust/migrations/`.

## local resource administration

`PeerCore::admin` requires a host-provided `PeerOptions::admin_authority`; it does not use
app registration metadata or the legacy lychgate dispatcher's caller role as authority.
bind the resource to its own stores and return an authenticated session that holds the
host's ACL/admin lock until the operation finishes. each operation obtains a fresh
session and checks the peer's live role. unauthenticated, unowned, and demoted callers
cannot use a retained handle.

the facade reuses managed accounts, inbound account knocks, and the invite store.
it does not expose account-link codes or device operations. privileged changes also
require the host's operation-bound strong authorizer; when absent, they fail closed.
there is no admin bridge or network binding. persistent knock ignore, expiring
knock grants, activity records, and resource policy are not provided by this facade.
