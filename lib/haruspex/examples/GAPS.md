# gaps

## target demo: one web app, two people

the goal is one browser implementation, usable as an installed PWA or a regular website. chat and files always belong together. use the same social and account views in both contexts, not a feature switch or a separate build per task. the two browser directories below describe today's scaffolding, not a requirement to maintain two clients.

- **nancy uses Tauri and the PWA.** start on Tauri, ideally hosting a hub. enroll the browser as a second device for nancy, with its own key. confirm both devices show the same person, not just the same display name.
- **fritzi uses only the website.** open it in a separate browser profile, create an independent identity and use a reachable hub without installing Tauri. installing a PWA is not required for WebAuthn. a regular tab and an installed PWA can share origin storage; installation is not an identity boundary.
- **prove portability.** fritzi sends a friend request. nancy accepts on Tauri and sees the accepted relationship in the PWA after reload. exchange a message and a file. compare each device's authorized inbox, including an item deliberately restricted to one app. fritzi should not see nancy's private contacts or inbox. repeat with Tauri offline to distinguish local persistence from a live hub query, then reconnect and check for duplicates.
- **add rollo on the CLI to test interoperability.** use a third identity and a different registered app to send and receive the same message and file formats. today the CLI can inspect its node, saved friend edges and app-scoped inbox, but it cannot exchange items. this is a separate test from nancy linking two devices.

## profile and app consent walkthrough (not implemented)

1. **create or connect.** on first run, let nancy choose a new identity or connect an existing one. creating a local node is not profile setup. choose a username for the selected hub, edit the bio and pick an avatar image. save, restart and reopen the editor. changing profile fields must not create a new identity.
2. **review access before sharing.** connect the existing identity to a new app. show the requesting app, selected identity and hub, why each permission is needed, what it can read or change, and when access expires. request profile read separately from edits and extension access. show which fields each scope covers; don't offer individual field toggles unless they can be enforced.
3. **try both decisions.** decline first and confirm the app receives nothing from the rejected request. then grant read only: show the profile but reject edits. request write access separately, inspect connected apps after restart, then revoke access and verify subsequent requests fail. show what happens to previously cached data; revocation is not remote erasure.
4. **edit and sync.** change the bio and replace the avatar on Tauri. observe the authorized app and hub receive the change, including verified image bytes, not just a hash. edit from the PWA, remove the avatar and reconnect an offline device. verify the removal survives and stale data does not restore it. show pending, synced or failed updates and distinguish a hub read from a local copy. compare what fritzi can see under friend disclosure rules with what nancy's own apps can read.
5. **extend the profile.** try `ext.presentation` with `accent_color` and a second, app-owned `ext.hello_music` with `favorite_genre`. these are proposed examples, not required core fields. give each namespace its own `v`. change one without overwriting the other. show an authorized reader rendering the accent, a reader without music access seeing no genre, and an app unable to write another app's namespace.

existing [scope types](../ts/src/social/scope.ts) distinguish dataset and extension namespace access, read and write, and `allow`, `deny` or `needs_prompt`. these decisions are not a consent screen. the examples need a trusted caller, a mapping from profile operations to enforceable scopes, and a way to request, review, persist and revoke grants. app registration, account login, device linking and disclosure to another person are separate decisions.

## mixed versions and retiring unsafe versions (not implemented)

run the same interaction with a pinned older client and a current client, then swap sender and receiver. show each build, the versions it supports, the applicable minimum, the version actually used or the reason for refusal, and the data before and after. use real codecs and policies, not a version label on two identical clients.

| case | expected demonstration |
| --- | --- |
| compatible addition | the current client adds an optional profile field. the older client edits the bio. verify the new field and untouched extension namespaces survive the stored record rewrite. check the wire round trip separately: older message codecs may drop unknown fields. |
| extension upgrade | a newer music extension adds data the old reader cannot interpret. show the supported profile without misreading or overwriting the newer namespace. distinguish an unsupported extension from a permission denial. |
| compatible live feature | both peers offer a feature at different versions. use the lower shared version when allowed. an absent optional feature stays off; unrelated operations still work. |
| breaking change | distinguish an unsupported message or record version from an unknown optional field. show the actual rejection or drop and ensure no unauthorized action or destructive rewrite occurs. |
| security retirement | illustrate a service raising the minimum for one operation from v1 to v2. a v1-only client must stop with an upgrade explanation. a client supporting v1 and v2 succeeds at v2. reject an explicit v1 request even after negotiation, and never retry below the minimum. repeat after reconnect and check an already-open session. |

the [compatibility contract](../docs/compatibility.md) separates core message `v`, stored record `v`, `ext.<namespace>.v` and negotiated live features. none is the app release number. current core message kinds support v1 and a missing message version defaults to v1. the v2 retirement scenario is illustrative: omitting the version must not bypass a future minimum. negotiating the lower version today is not enforcement of a security minimum.

**core decisions still needed:** who sets and distributes the minimum, whether it applies to a message kind, feature or stored schema, and how clients report an upgrade requirement. enforce the minimum at the receiving boundary, not just in the UI. define safe migration or read-only recovery for older stored data separately from rejecting live traffic. don't implement this policy inside hello.

## what needs to land before that demo works

1. **accounts and authenticators.** exercise the [existing HTTP lychgate](../rust/examples/account-lychgate.rs) with the web client first. align its allowed origin, WebAuthn relying party and browser URL. verify registration, sign-out and sign-in with both a platform passkey and a roaming FIDO2 security key (such as a YubiKey). these are unverified demo paths, not evidence that WebAuthn is missing. reusable optional Tauri hosting is separate work.
2. **device enrollment and data access.** verify the second device's binding independently of account login. distinguish data fetched from a hub from data replicated between devices. define which relationships, private contacts, inbox items and file references each app can read, and what remains available offline. sharing a reference does not transfer file bytes. the [dataset sync proposal](../docs/dataset-sync.md) is a draft, not an implemented inbox sync API. never copy device secrets or sessions.
3. **social panel.** assess extraction from Skein of the reusable people, requests, presence, profile and inbox workflows. Haruspex should provide authorized loaders and actions; examples should mount them. keep private contact notes separate from shared relationships. verify add, approve, decline, reload and revocation, not just card rendering.
4. **administration.** use an authorized account to manage invites, users, roles, groups and API keys for the selected service. verify a regular user cannot perform those operations. a linked device or portable friendship must not confer admin access. distinguish missing example wiring from missing public admin views or server operations.
5. **delivery and transport.** first persist one authorized exchange across different app IDs. then demonstrate the same operation (for example, a knock) over HTTP and iroh with the same authorization and outcome. using HTTP for accounts and iroh for presence alone does not establish that. keep transport adapters and delivery policy out of example UI code.

## current implementation and limitations

### accounts, identity and security

- only `hello-haruspex` mounts the external HTTP hub selector and account/group panels. the reference server allows one configured `localhost` origin; the PWAs currently use `127.0.0.1`. verify account and group changes against a matching origin before claiming a working demo. the admin workflow above is not wired.
- multiple Tauri instances can share a dev server with separate keys and databases. that is not hub hosting: `--hub-port` rejects rather than binding a listener. extract reusable HTTP hosting from the Rust example before offering an optional hub per instance, with separate ports and sessions. no iroh hub client is wired.
- local peer-key reconstruction verifies that the saved secret key matches the node id. this proves local key binding only, not a document or rotation assertion.
- the security screen is missing. use public identity APIs to inspect the identity document and device keys, demonstrate key rotation and enroll a strong credential where supported. a successful WebAuthn login alone does not demonstrate any of those operations.
- browser identity creation is explicit and reuses an existing key; it rejects if cross-tab locking is unavailable rather than risking key replacement. Tauri initializes one local iroh key per data directory at first boot. Rust exposes `PeerDirectory`, but there is no shared browser/Tauri profile port or verified avatar-blob composition. the TypeScript public surface has validation but no IndexedDB profile store; avatar hashes are not image bytes.
- a reusable first-run profile editor is still needed. demonstrate display name, avatar and `ext["presentation"]` accent with `ProfileRules` controlling disclosure. don't treat a display name as identity proof.
- the public `createLinkDeviceFlow` orchestrates host-provided account calls. hello does not wire it, and the flow alone does not prove enrollment or replicate data. encrypted bundles, key slots and signed attestations are outside the current demo.

### connections, social policy and discovery

- browser share-link creation encodes a node reference. consuming a deep link, resuming `PendingConnections` and completing an authorized request are not wired. Rust `friend_link` and `add_friend` reject; a matching public Rust codec is still needed.
- choose a target before showing knock name and message fields. `hello-haruspex` can select a P2P node and has a local node ID, but does not wire `KnockRequestFields`, a `KnockStore` and `KnockTransport` to `sendKnock`. demonstrate the responder's pending list, approval or denial and the returned outcome. transport acknowledgement is not approval, and approval alone is not an ACL grant.
- browser friend listing is unavailable: the public social transaction loader needs an explicit peer scope and does not provide an all-peer friend-edge snapshot.
- `projectFriends` projects already-authorized friend edges and contact snapshots; it does not load or authorize them. `InboxPanel` displays prepared inbox cards and can forward selected actions to a host callback, but it is not an add-friend, approval, friend-list-loading, or presence workflow. the public add-peer flow and pending-connection store track connection, knock, and authentication progress; they do not create or approve social friend edges.
- hello has no durable path for applying incoming friend decisions. verify request and message policy, including a denied sender, and group-scoped relay with an offline recipient. don't implement another policy engine in the examples.
- Tauri starts the Friendz handler, heartbeats and augur LAN discovery. its frontend does not display nearby or presence events. a nearby node is not a friend. browser Friendz exchange over midden, gossip and application extension handling are not demonstrated.

### inbox, chat and files

- chat is not delivered in any example. wire `sendShare` to an authorized recipient and delivery path, not a raw stream. verify `hello:message` and `hello:file` items survive reload and that replay does not duplicate them.
- Rust `SocialInboxStore` backs persisted inbox rows, but no hello handler persists incoming chat. `hello-haruspex` reads the browser inbox through a host-owned read grant; no incoming chat path populates it.
- selecting a file is not a transfer. the examples lack a complete iroh-blobs offer, verified midden stream and receive/store path. enforce the 25 MiB cap on both ends and check size and BLAKE3 digest against the item metadata before exposing the file. existing send-side size checks do not demonstrate this.
- registry entries (`hello-pwa`, `hello-haruspex`, `hello-tauri`, and `hello-cli`) are app presentation metadata. they do not imply inbox kinds, authorization, delivery, or cross-app grants.
- the Rust example needed `AppEntry::new` to construct a minimal registry entry through the public API. this solves registration only.
