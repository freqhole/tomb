//! reviewed adapter imports: (importing file, adapter module, reason). only shrinks.

pub(super) const BASELINE: &[(&str, &str, &str)] = &[
    (
        "peer/bootstrap/sqlite.rs",
        "devices::sqlite",
        "bootstrap assembles the on-disk device store",
    ),
    (
        "peer/bootstrap/sqlite.rs",
        "peer::avatar::sqlite",
        "bootstrap assembles the on-disk avatar store",
    ),
    (
        "peer/bootstrap/sqlite.rs",
        "sqlite",
        "bootstrap opens the configured store paths",
    ),
    (
        "knock/sqlite/admin.rs",
        "account::sqlite",
        "the accept workflow reads the account row through the account adapter",
    ),
    (
        "knock/sqlite/admin.rs",
        "device::sqlite",
        "the accept workflow links the device through the device adapter's helpers",
    ),
    (
        "invite/sqlite/admin.rs",
        "account::sqlite",
        "the invite workflow reads the account row through the account adapter",
    ),
    (
        "invite/sqlite/admin.rs",
        "device::sqlite",
        "the invite workflow builds a device store from the adapter",
    ),
    (
        "invite/sqlite/resource.rs",
        "acl::sqlite",
        "an app invite redeem writes its grant with the same checked writer as knock acceptance",
    ),
    (
        "invite/sqlite/resource.rs",
        "identity::sqlite",
        "an app invite redeem adds a new person's identity and device with the identity adapter's writers",
    ),
    (
        "credential/manage.rs",
        "credential::sqlite",
        "credential management builds the concrete sqlite credential store",
    ),
    (
        "registration/sqlite/accounts.rs",
        "account::sqlite",
        "registration builds the concrete sqlite account store",
    ),
    (
        "registration/sqlite/accounts.rs",
        "identity::sqlite",
        "registration builds the concrete sqlite identity store",
    ),
    (
        "registration/identity.rs",
        "identity::sqlite",
        "identity-only registration builds the concrete sqlite identity store",
    ),
    (
        "registration/mod.rs",
        "registration::sqlite",
        "the registration facade re-exports `sqlite::accounts` to keep the public `registration::accounts` path",
    ),
    (
        "social/mod.rs",
        "social::store::sqlite",
        "the social facade exposes the concrete sqlite store as its adapter assembly boundary",
    ),
    (
        "webauthn/passkey.rs",
        "account::sqlite",
        "the passkey ceremony wires concrete sqlite stores (a composition root in practice)",
    ),
    (
        "webauthn/passkey.rs",
        "auth::sqlite",
        "the passkey ceremony wires concrete sqlite stores (a composition root in practice)",
    ),
    (
        "webauthn/passkey.rs",
        "challenge::sqlite",
        "the passkey ceremony wires concrete sqlite stores (a composition root in practice)",
    ),
    (
        "webauthn/passkey.rs",
        "credential::sqlite",
        "the passkey ceremony wires concrete sqlite stores (a composition root in practice)",
    ),
    (
        "webauthn/passkey.rs",
        "device::sqlite",
        "the passkey ceremony wires concrete sqlite stores (a composition root in practice)",
    ),
    (
        "webauthn/passkey.rs",
        "identity::sqlite",
        "the passkey ceremony wires concrete sqlite stores (a composition root in practice)",
    ),
    (
        "webauthn/passkey.rs",
        "invite::sqlite",
        "the passkey ceremony wires concrete sqlite stores (a composition root in practice)",
    ),
    (
        "webauthn/passkey.rs",
        "registration::sqlite",
        "the passkey ceremony wires concrete sqlite stores (a composition root in practice)",
    ),
    (
        "auth/sqlite.rs",
        "account::sqlite",
        "adapter to adapter: the api key lookup reuses the account row query",
    ),
    (
        "device/sqlite.rs",
        "account::sqlite",
        "adapter to adapter: allowing a device reuses the account row query",
    ),
    (
        "device/sqlite.rs",
        "identity::sqlite",
        "adapter to adapter: allowing a device adds the device through the identity adapter",
    ),
    (
        "registration/sqlite/mod.rs",
        "credential::sqlite",
        "adapter to adapter: one transaction across credential, identity and invite tables",
    ),
    (
        "registration/sqlite/mod.rs",
        "identity::sqlite",
        "adapter to adapter: one transaction across credential, identity and invite tables",
    ),
    (
        "registration/sqlite/mod.rs",
        "invite::sqlite",
        "adapter to adapter: one transaction across credential, identity and invite tables",
    ),
];
