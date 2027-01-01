# haruspex sealed chat (SEAL-SPIKE)

status: **phase 4 done** (a proof of concept, section 12): the crate in `lib/haruspex/seal/`, fixtures in `lib/haruspex/rust/fixtures/seal/`. checkpoints 1 to 3 approved by the owner (mls through openmls, wasm in the browser, S1 device key, K2 tickets, standalone crate during the spike, pq by default with classical as the supported fallback, key rotation and re-key as a foundation). nothing here changes existing code or adds a dependency to any repository manifest. history of the checkpoints follows. chat uses MLS through OpenMLS; groups are wanted asap; the sqlite library version is not a concern; the browser variant "openmls compiled to wasm" was to be costed (done, section 5.1). nothing here changes existing code or adds a dependency to any repository manifest.

legend: **[v]** verified on 2026-12-23 (web page or read-only registry lookup, listed under sources); **[u]** from my own knowledge, unverified; **[probe]** checked in a throwaway project in `/tmp` (deleted afterwards, nothing in the repository touched).

removed from the options by the owner: libsignal (also AGPL) and OpenPGP through rPGP (delta chat's stack). they are no longer evaluated here.

## 1. requirements (settled)

### facts the design must fit (from the repository)

- chat is not on the wire yet. the chat ui exists (`ts/src/solid/ui/chat`), but there is no chat message type, no envelope and no sealing code in rust or ts (a search for seal, encrypt, aead, hkdf, x25519 and ciphertext finds only unrelated words and key-parsing code). the road plan intends an item envelope with `body: { suite: "none", ... }` now and a sealed suite later; that envelope does not exist yet either.
- chat is direct-only today and a relay refuses every kind except signed friend statements. a relay item is `id, kind, target, from, payload, expiresAt, handedBy, receivedAt` (`ts/src/relay/ports.ts`), so a relay already sees sender, target, kind, size and timing.
- a device is a signing key only. the device log (`ts/src/devices`, ops `genesis`, `add_key`, `remove_key`, `restore_key`) derives the active device set; it has no field for an encryption key and is capped at 1,024 ops (`MAX_DEVICE_HISTORY`).
- signatures are already suite-tagged: a table in `ts/src/identity/verify-signature.ts` (`ed25519-v1`), unknown suite is false, never a throw.
- crypto already in the dependency tree: rust `ed25519-dalek 3`, `sha2`, `blake3`, `rand` (no aead, no key agreement); ts `@noble/curves ^1.9.7` and `@noble/hashes ^1.8.2` (no cipher package).

### decisions already taken (earlier plan and the owner's answers)

| topic | decision |
|---|---|
| envelope | a `suite` tag from day one; unknown suite fails closed; never a silent downgrade |
| recipients | a message is sealed to each active device of each member; the caller passes the list, sealing never tracks membership |
| scope of v1 | two-person thread, text and small items, multi-device on both sides, offline delivery through a relay that holds ciphertext only |
| forward secrecy | coarse is acceptable and must be stated; key rotation is a launch requirement; a per-message ratchet is welcome if it is cheap enough |
| post-quantum | not required at launch; must be a suite change plus a key rotation, not a migration project |
| history for a new device | none in v1 (described later, built only if needed) |
| metadata | a relay may see sender, target, kind, size and time in v1; "hide the sender" is a later option (a relay then cannot tell friends from strangers) |
| browsers | current evergreen browsers; wasm is acceptable |
| licenses | everything is free and open source; mit or apache preferred, agpl acceptable |
| attitude | stand on existing open source libraries; write as little crypto as possible; no custom primitives |
| groups | arrive with the signed group log; v1 must not block them |

### threat model, in plain words

must not read: a relay (and its disk and logs), other apps or eavesdroppers on the transport, a thief of a device after it is removed from the device set. may read: the two people's active devices at the time of sealing. not claimed: delivery (a relay can drop, delay or replay, so the receiver dedups and the outbox retries), protection of what a stolen device already holds (storage at rest is out of scope), hiding metadata from the relay.

## 2. what exists in the codebase and what is new

short answer: **all the crypto is new.** what exists is the plumbing the crypto plugs into.

exists and is reused whatever we choose:

- the signed device log and the derived active device set (who the recipients are), in rust and ts.
- the signature suite table (`ed25519-v1`) and device signers (sign without exposing the private key).
- canonical json for signed statements, `blake3` ids, relay item store and policy, the relay hold and outbox loops, friend request and outcome payloads.
- the chat ui (view side only).

new for every option: an encryption key per device (and a way to publish it, rotate it and delete the old private key), the sealed envelope and its suite table, recipient selection from the device set, typed open errors, relay kinds for sealed items, persistence of the keys, a conformance suite in both languages, and a relay rule change (sealed items may be held, plain chat may not).

so "what is involved" is mostly the list above, and the options differ in how much of it a library already does.

## 3. the candidates still in play

| | (a) stateless seal with HPKE | (c) MLS with OpenMLS | (b) Olm and Megolm with vodozemac |
|---|---|---|---|
| idea | each message gets a random content key; that key is wrapped to every active device key with HPKE (RFC 9180); our ed25519 signature authenticates the sender | every device of both people is a member of one MLS group; the protocol keeps shared secrets, advances them and rotates them | pairwise ratchet per device pair (olm) plus a sender key (megolm) |
| state kept | only each device's own key pair(s) | a group state per thread per device, must never be lost | a session per device pair and per room |
| forward secrecy | coarse, by rotating and deleting device keys | per message and per epoch; post-compromise security after an update | yes, per message |
| rust library | `hpke` 0.15.3 (mit or apache-2.0) **[v]** | `openmls` 0.10.0 (mit) + a provider + storage **[v]** | `vodozemac` 0.12.0 (apache-2.0) **[v]** |
| ts library | `@hpke/core` 1.10.1 and friends (mit) **[v]** | `ts-mls` 2.0.0 (mit) **[v]** | none first-party; third-party wasm only **[v]** |
| audit | none known for either **[u]** | openmls: srlabs audit, sponsored by the sovereign tech agency, 8 findings (1 high) fixed (2026-05) **[v]**; ts-mls: its readme says it has **not** been audited **[v]** | least authority, 2022 **[v]** |
| post-quantum | x-wing hybrid in both libraries **[v]** | openmls: draft suites behind a feature **[v]**; ts-mls: x-wing and ml-kem **[v]**; the two use **different** suite ids today (see 5) | none **[u]** |
| groups | caller passes member devices; no group state | built in | megolm |
| relay and offline fit | excellent: one self-contained blob | needs ordering for commits; needs key packages fetchable while the owner is offline | needs one-time keys and session ordering |
| our glue (estimate, **[u]**) | 300 to 500 lines per language | 2,000+ per language | 1,500+ per language |

(a2) an age-style envelope (`age` 0.13.0 rust, `age-encryption` 0.4.0 ts) is a variant of (a) with the same shape and no key ids; it adds nothing the owner needs, so it is not carried further. nostr's nip-44, keybase, wire, element and delta chat were reviewed for lessons (section 7), not as options.

## 4. option (a), walked through slowly

what it is: the usual "encrypt once, lock the key for each reader" pattern.

1. a device creates an encryption key pair (a different key from its signing key) and announces the public half in a signed statement ("device D, encryption key K, suite S, valid from T"). the statement counts only while D is in the active device set.
2. to send, the sender picks a random content key, encrypts the message once with it, then for every active device of both people wraps the content key to that device's current public key (this wrap is what HPKE provides). it signs the envelope with its own device signing key.
3. the envelope says: suite, sender, the list of (device, key id, wrapped key), the ciphertext, a message id. a relay holds it as an opaque blob.
4. a receiving device finds its entry, unwraps with its private key, decrypts, verifies the signature against the sender's active devices. anything wrong (unknown suite, no entry for me, key already deleted, bad signature, tampered) fails closed with a typed reason.
5. **rotation**: a device publishes a new key statement now and then. senders use the newest one; the old private key is kept only for a retention window (the relay hold time plus margin) and then deleted. messages sealed to a deleted key can never be opened again: that is the coarse forward secrecy. changing the algorithm (post-quantum) is the same step with a new suite id.

what we write ourselves: the statement and its rotation and deletion rules, recipient selection, the envelope and its suite table, wrapping calls to the library, typed errors, key storage. about 300 to 500 lines per language **[u]**. there is no session state to synchronize between a person's devices, and messages can arrive late, twice or out of order without harm.

what it does not give: no per-message forward secrecy, no post-compromise security beyond "rotate and delete", no group state tracking.

one weak spot to be honest about: the ts library (hpke-js, one maintainer, its own pure-js primitives) has no audit that i know of **[u]**. the rust `hpke` crate is widely used (30 million downloads) **[v]**. rfc 9180 test vectors plus our own shared vectors run in both languages, so a mistake in one implementation shows as a mismatch against the other.

## 5. option (c), OpenMLS, in depth

### what MLS is, in plain words

MLS (RFC 9420) keeps one shared secret per group and advances it ("an epoch") every time membership changes or someone updates their key. members are the leaves of a tree, so a change costs a logarithmic number of operations. you get forward secrecy and post-compromise security for free from the protocol, and an application message is one small blob for everyone. the price is that every member must stay in step with the same sequence of changes ("commits").

### the pieces an app has to provide (from the OpenMLS book **[v]**)

- **a delivery service (DS):** stores key packages and relays messages. it also decides the order of commits.
- **an authentication service (AS):** decides whether a credential is valid for a person. in ts-mls this is a hook, `authService`; in openmls it is the credential validation you write around `BasicCredential`.
- **a storage provider:** all group state is written continuously to it; key material deleted by openmls must be irrevocably deleted by the store (that is how forward secrecy survives restarts). openmls treats the store as trusted.
- **a crypto provider:** `openmls_rust_crypto` 0.7.0 (uses `ed25519-dalek ^3`, which is the same major we already depend on, plus `hpke-rs 0.8`, `chacha20poly1305 0.11`) or `openmls_libcrux_crypto` 0.5.0 (formally verified ml-kem and x25519) **[v]**.

### the story for our case: alice has two devices (a1 pwa, a2 tauri), bob has one (b1)

1. **identity:** each device needs an MLS signature key. openmls and ts-mls both support ed25519 suites, so our existing `ed25519-v1` device key can be the MLS signature key, which would let the existing device log vouch for it (the credential binds identity and device key). the openmls signer is a trait, so it can wrap our `Signer`. the alternative is a separate MLS signing key announced by a signed statement. a design choice for phase 3.
2. **key packages:** each device creates key packages (signed one-time prekeys) and must make them available. a package is meant to be used once, has a lifetime (default 84 days) and must be replenished, plus one reusable "last resort" package **[v]**. today a relay holds items for one target; here someone must fetch a friend's package while the friend is offline. the friend flow can carry one in the accept message, and our own devices can hand each other packages directly, but a new relay kind and a replenish loop are needed. nostr's marmot / white noise (mls over nostr relays, openmls underneath) publishes key packages as relay events **[v from search snippets]**, so the pattern has a precedent.
3. **creating the thread:** when the friendship exists, one side creates the group and adds the other person's devices. that produces a commit (for existing members) and a welcome (for each new member), both blobs we deliver through a relay as sealed kinds.
4. **sending:** an application message is one MLS blob; we deliver one copy to each member device (same fan-out as option (a)).
5. **a device is added or removed (device log change):** some member commits an add or remove proposal; everyone applies it in order. when two devices commit at the same moment the epochs fork and the loser must retry. a relay that only holds blobs gives no ordering, so we would write a rule such as "a commit names its epoch; on conflict re-propose" plus a resync path (an external join or a fresh welcome) for a device that was offline longer than the relay keeps anything. this is the part with the most original logic.
6. **rotation:** each device periodically self-updates (an update commit), which is the "key rotation is foundational" requirement, built into the protocol rather than a statement scheme we invent. changing the algorithm for an existing group means a new group (reinit or a fresh welcome); post-quantum suites exist in both libraries but carry different ids in each (openmls: draft codes such as 16 or 77, behind the `draft-ietf-mls-pq-ciphersuites` feature; ts-mls: private-use ids `0xf00d` and up) **[v]**, so cross-language pq groups are not interoperable today; the classical suites 1 and 3 are.
7. **offline for a long time:** a device that misses commits cannot decrypt until it resyncs. this is the "unable to decrypt" class of problem the matrix world knows well.

### what we would own, in a list

key package publishing, replenishing and fetching (with a relay kind); credential validation tied to the device log; mapping device-log changes to add and remove commits; commit ordering and conflict retry; resync for stragglers; epoch retention (how many past epochs to keep for late messages); storage adapters (see below); relay kinds for welcome, commit and application messages; typed errors; conformance vectors for our application layer; and all of it twice, once for each language.

### integration facts found while checking **[probe unless marked]**

- **sqlite clash in the workspace:** `openmls_sqlite_storage` 0.4.0 uses `rusqlite 0.41`, which needs `libsqlite3-sys ^0.39`. in a clean project it resolves together with `sqlx 0.9` (one `libsqlite3-sys 0.39.1`), but the tomb workspace lock has `libsqlite3-sys 0.40.0`. the owner says a version alignment is not a concern; the alternatives are our own `StorageProvider` over sqlx or openmls's in-memory storage with snapshots.
- **ts-mls, explained:** `ts-mls` is a complete implementation of the MLS protocol written in TypeScript: it is to TypeScript what OpenMLS is to Rust. it creates key packages and groups, builds commits (add, remove, update), produces welcomes, encrypts and decrypts application messages, and returns a new immutable group state each time (we would store that state). it has hooks for the parts the app must decide (`authService` for "is this credential allowed"), and a custom crypto provider. it speaks the same wire format as OpenMLS (interop-tested), but it is a separate code base by a different, single author, and its readme says it has **not** been audited **[v]**.
- **interop:** openmls is interop-tested against mls++, mls-rs, bouncycastle and ts-mls **[v]**, and is in production at wire, xmtp, cloudflare meet, the guardian's coverdrop and nostr's marmot **[v]**. maintained by five people across phoenix r&d and cryspen **[v]**.
- **license and msrv:** mit; msrv 1.94 **[v]** (the toolchain here is 1.100).
- **features that matter to us (openmls 0.10.0 crate features) [v]:** `js` (wasm in the browser), `draft-ietf-mls-pq-ciphersuites` (post-quantum suites), `fork-resolution` (helpers to repair a forked group), `sqlite-provider`, `libcrux-provider`, and the experimental `virtual-clients-draft` (a draft in which a person's several devices act as one member, interesting for multi-device, not for v1).

### 5.1 the browser question, costed and measured **[probe]**

the owner asked whether to run openmls itself in the browser through wasm instead of the ts-mls package. i built and ran a throwaway crate in `/tmp` (deleted afterwards) with `openmls 0.10`, `openmls_rust_crypto 0.7`, `openmls_basic_credential 0.7` and `wasm-bindgen`, exercising a real multi-device flow: three devices (alice-1, alice-2, bob-1) in one group; a2 and b1 added with one commit and joined by one welcome; a1 sends; both read it; a1 then removes a2 (a "stolen device"), b1 applies the commit, and a message sent after the removal is readable by b1 and **not** by a2.

| measurement | result |
|---|---|
| host test (rust, in-memory provider, ciphersuite 1) | passes: both devices read the message; after the removal b1 reads and the removed a2 cannot |
| same flow with the post-quantum hybrid suite (ml-kem-768 plus x25519 key agreement, ed25519 signatures, draft id 16) | passes with the same code; one constant changed plus the group config; features `draft-ietf-mls-pq-ciphersuites` on openmls and the pure-rust provider |
| wasm32 release build, size-optimized, classical suites | 1.95 mb, 1.54 mb after `wasm-opt -Oz`, about 0.56 mb gzipped; build 26 s cold |
| wasm32 release build with the post-quantum suite enabled too | 2.07 mb, 1.63 mb after `wasm-opt -Oz`, about 0.60 mb gzipped |
| the wasm package run under node (`wasm-pack build --target nodejs`) | the same flow passes inside wasm, randomness and time through the `js` feature (not yet run in a real browser) |
| probe code | about 110 lines for the whole flow and its test; the app-facing binding surface will be larger |

what this says:

- the api is workable: three devices, add, send and remove took one short file. the one surprise was `MissingRatchetTree`: a welcome only works if the group is created with the ratchet tree extension (or the tree is delivered separately); that is a config line we must set.
- the size is acceptable for a pwa (about 0.6 mb gzipped, and the classical-only build may shrink with fewer suites; **[u]**), and the repo already builds wasm with wasm-pack (`lib/midden`). note that `wasm-pack`'s own `wasm-opt` step failed validation here (it needs the bulk-memory feature flags); running `wasm-opt` ourselves with those flags worked, a build detail, not a blocker.
- running openmls in the browser means **one implementation on both sides**: audited code everywhere, identical behavior, and post-quantum interop for free (the pq suite ids differ between openmls and ts-mls, so with ts-mls on one side and openmls on the other only the classical suites interoperate).
- the costs: we write and maintain a thin wasm binding (an `async` boundary to our signer is the awkward part, see 9.3), a build step, storage snapshots in indexeddb, and secrets live in wasm memory (no reliable zeroizing).

browser options, side by side:

| option | what it is | for | against |
|---|---|---|---|
| W1: openmls compiled to wasm, our own thin bindings | the probe, grown into a small binding | audited, one behavior, pq works across devices, no second library to track | we own the bindings and build step; about 0.6 mb gzipped |
| W2: `@wireapp/core-crypto` 12.0.0 **[v]** | wire's open source wrapper: openmls plus proteus behind one api, wasm and ts bindings, indexeddb keystore encrypted with aes-gcm in the browser, sqlcipher elsewhere | a ready-made wheel to borrow design from (browser key storage in particular); same openmls inside | license is GPL-3.0 **[v]** (the owner accepts agpl; gpl-3.0 is to be confirmed); 8.4 mb unpacked; wire-shaped api (client ids, conversations, proteus) **[u]** |
| W3: `ts-mls` 2.0.0 | pure typescript implementation | no wasm, small, immutable state | not audited per its readme; different author and code; pq suite ids not interoperable with openmls today |
| W4: xmtp's `@xmtp/wasm-bindings` 1.11.0 **[v]** | libxmtp's openmls-in-wasm with an opfs-sqlite store (mit) | proof that openmls-in-browser ships to production | 13 mb, built around xmtp's network and identity; inspiration only |

recommendation: **W1**, with W2 and W4 as references for browser storage and wasm packaging. ts-mls (W3) stays as the fallback if wasm proves a problem in a real browser, limited to the classical suite until the pq suite ids converge.

### honest summary of (c)

the strongest "giant" for the rust side (audited, maintained, pq suites on the way, used widely), with real forward secrecy and groups included. the work we cannot avoid is delivery and ordering over relays that are not sequencers, key package logistics, and keeping two language implementations in agreement. realistic range: weeks, not days, per language **[u]**.

## 6. how the options fit together, and the decision

earlier i wrote "hpke now, mls later as a second suite". that was muddled, so plainly:

- the envelope has a suite tag. a suite can name how a message is protected: `hpke-v1` (stateless seal) or `mls-...` (an MLS message). nothing forces us to have both; the tag only makes a later change possible without a wire break.
- the reason hpke came up at all is that sealing has other consumers than chat: relay-held friend requests and outcomes (a request to someone who is not yet a friend: no group, no key package) and sealed backups (DEV2). those are one-shot seals, and MLS cannot do one-shot. so some stateless seal is needed anyway.
- **and if we choose MLS for chat, the stateless seal comes almost free:** `ts-mls` already depends on `@hpke/core`, and `openmls_rust_crypto` already depends on `hpke-rs`, so both languages would already carry an HPKE implementation. a one-shot seal would be a small function over libraries we already trust enough to ship.

so the real question is only this: **should chat itself use a stateful session protocol (MLS) or a stateless per-message seal?**

three plain criteria:

1. **do you want per-message forward secrecy and post-compromise security at launch?** MLS yes; stateless seal gives only the coarse rotation version.
2. **how soon are groups?** the group log is planned. MLS handles groups with the same code; the stateless seal handles them by wrapping to more devices, which scales to a handful of members but gives no ratchet.
3. **how much new moving machinery are you willing to own at MVP?** the stateless seal owns key statements and rotation. MLS owns key packages, commit ordering and resync, storage and two language implementations. i would estimate 4 to 6 times more glue **[u]**.

my view: if the goals are "stand on giants", rotation and post-quantum as foundations, and groups soon, MLS via OpenMLS is the right long-term home and the only candidate that puts audited code at the core on the rust side. for a two-person MVP the stateless seal ships much faster and with far fewer failure modes (late, duplicate or out of order messages are harmless). neither choice blocks the other because of the suite tag. either is defensible; the deciding input is how soon groups and per-message forward secrecy matter to you.

## 7. lessons borrowed from others

- **matrix-sdk-crypto (not a dependency; inspiration):** `matrix-sdk-crypto` 0.21.0 (apache-2.0) is the matrix client crypto state machine (`OlmMachine`: device keys, cross-signing, olm sessions, megolm sharing, key backup, verification, `CryptoStore` with memory, sqlite and indexeddb) over `vodozemac`; the wasm package is about 6 mb **[v]**. it is built on matrix ids and events and would be a second authority for "which devices are mine" next to our device log **[u for the exact coupling]**, so we do not adopt it. borrow: encrypt once and wrap the key per device (matrix does it with megolm over olm **[v]**); rotate keys by message count or age (about 100 messages or a week **[u]**); share history with a new member as an encrypted bundle plus one sealed key (msc4268, merged april 2026 **[v]**), which is the later answer to "should a new device read old messages"; return a typed reason when a message cannot be read (withheld, no key yet, deleted) **[u]**; zeroize keys and bound what is kept, as the vodozemac audit asked **[v]**; storage traits with memory, sqlite and indexeddb adapters and a conformance suite.
- **vodozemac alone:** usable (apache-2.0, audited by least authority in 2022) with our own wasm shim, but it carries session bookkeeping, has no post-quantum suite and no group protocol, so it costs the same class of work as MLS with fewer benefits. rated third.
- **delta chat:** end to end encryption with a key wrapped per device, no forward secrecy yet, and a stated plan of post-quantum suites plus "reliable deletion" (forward secrecy by deleting keys) rather than a ratchet **[v]**. the same plan as our coarse rotation. no technical reuse for us.
- **nostr nip-44 and nip-17:** static key agreement, audited by cure53 with no exploitable flaw but no forward secrecy **[v]**; nip-17's "gift wrap" (an ephemeral outer key so relays do not see the sender) is the pattern for the later "hide the sender" option.
- **wire:** moved from a signal-style protocol to mls on openmls **[u]**; the lesson is that migrating a deployed protocol is expensive, which is what the suite tag, rotation and fail-closed are for.
- **keybase and element:** per-device key bookkeeping and "unable to decrypt" after device changes **[u]**: the device log as the single source of recipients and typed open errors are the guards.

## 8. owner decision (checkpoint 2, closed)

chat uses **MLS through OpenMLS** (rust). groups are wanted asap. the sqlite version alignment is not a concern. the browser variant "openmls compiled to wasm" was to be costed (section 5.1: measured, recommended as W1). matrix-sdk-crypto and other real-world code are inspiration (section 7), not dependencies. the stateless hpke seal remains the answer for one-shot items (relay-held friend requests, sealed backups) as a separate later card; it will reuse the hpke libraries that openmls already brings (`hpke-rs`), not a new dependency family.

## 9. phase 3: design sketch (for checkpoint 3)

one rule governs the design: **openmls owns the keys, the rotation, forward secrecy and the group state machine; haruspex decides who may be in a group (from the device log and, for groups, the group log) and carries the bytes.** the more of the glue is written once in rust and compiled both for the host and to wasm, the less is written twice.

### 9.1 shape: one rust crate, used on the host and as wasm

- a new standalone rust crate (working name `seal`, location decided at approval; not part of the existing `haruspex` crate until integration) that wraps openmls behind a small, haruspex-shaped api: create a thread, accept a welcome, add and remove devices, send, open, rotate, export and import state. it is `no io`: the caller passes the bytes in and out, the clock, randomness (through the provider) and the list of allowed devices.
- desktop and cli use: tauri and cli link the crate. browser use: the same crate compiled to wasm with the `js` feature and a thin `wasm-bindgen` layer; the ts side is a small wrapper that moves bytes between the wasm module, the relay and indexeddb. there is **no mls logic in ts**.
- the ts side computes the active device set (existing code in `ts/src/devices`) and passes it to the wasm call as a plain list, so the wasm module needs no callbacks and no async boundary.

### 9.2 envelope and suites

- the relay item `kind` is one new kind, `haruspex:mls`, held under the existing relay policy (friends only, per-target limits, ttl). the old rule stays: plain chat is never held; only this kind is.
- the payload is an envelope `{ suite, thread, body }`: `suite` is our own string (`mls-1`, meaning MLS ciphersuite 1 `MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519`, the mandatory suite every library supports), `thread` is the mls group id (random 16 bytes), `body` is the opaque tls-serialized MLS message (key package, welcome, commit, proposal or application message). a table maps our suite strings to MLS ciphersuites, one new entry per suite, like the signature table.
- the sender needs no extra signature: mls messages are signed by the sender's leaf key and authenticated by the group.
- the group is created with the **ratchet tree extension** and **private (ciphertext) wire format** so welcomes are self-contained and a relay cannot tell a commit from a chat message (`[probe]` found the ratchet tree requirement; the wire format policy is **[u]**, to verify in phase 4). padding is set so message sizes fall into a few buckets **[u]**.

### 9.3 device keys: reuse the device ed25519 key (S1, recommended for the spike and v1), upgradeable to a separate key (S2)

mls needs each device to have a signature key; it signs commits, key packages and messages, and other members check it. two options:

- **S1: reuse the device ed25519 key (the iroh key).** nothing new to publish: the credential in the key package is the device's peer key, and the check "is this device allowed" is the existing device log lookup (is that key in an active device set of that identity). the wasm module is given the device's key seed, the same way the browser app already holds the iroh key in indexeddb and in javascript memory today.
- **S2: a separate MLS signature key per device, bound by a signed statement.** the device signs once, with its device key, a statement `{ domain: "haruspex/mls-binding/v1", identity, device, mls_key, suite, at }`; that statement is the credential, and the check verifies the binding and the device log. no change to device ops or the authority rule, but one more statement type, its creation, verification and rotation (about 150 more lines), and a second key to store.

what the real differences are, in plain words:

| | S1 reuse | S2 separate key |
|---|---|---|
| complexity | simpler: no new statement, no second key | one more concept and about 150 lines |
| is the key "in wasm" a new exposure? | no new exposure in the browser: the app already holds the key in javascript memory, and wasm shares the page's process and origin; anyone who can read one can read the other. not a strong argument for S2 | the device key stays out of wasm, a small gain in the browser only |
| hardware-backed or async device keys | would block them: the openmls signer is synchronous and needs the key in process. nothing in haruspex uses such keys today | works: the device key signs the binding once, outside openmls |
| one key in two protocols | a cryptographic hygiene point; mls signatures carry a label prefix so they cannot be confused with our statements, so the practical risk is low | clean separation |
| rotating the device key | the mls identity changes with it: rotate = remove the old device from threads and add the new one, which is what a device change already is | the binding is re-signed; mls leaf keys rotate independently anyway |
| precedent | | xmtp uses S2 because wallet keys are cold and cannot sign often, a reason we do not have: our device keys are hot |

recommendation, revised after the owner's note about the iroh key: **S1 for the spike and v1**, with the credential carrying a version byte so S2 can be introduced later without a wire break. (the earlier S2 recommendation leaned on keeping the key out of wasm; given the browser already holds it in javascript, that gain is small.)

### 9.4 key packages: how a friend gets one

what a key package is, in plain words: to add a device to a group while that device is offline, the person adding it needs something the device prepared earlier: a small signed "ticket" holding the device's public keys (single-use, valid for 84 days by default). the device makes a batch of tickets ahead of time and must put them somewhere others can reach. the question is only where they wait.

- **K1: relay-held tickets.** each device uploads tickets to its relays; a friend fetches one and the relay marks it used. a new relay feature (a store the device writes and friends read, with consume-on-read). **marmot** does this: marmot is an open protocol (and rust kit, `mdk-core` 0.8.0, mit) for mls group chat over nostr relays, built on openmls; its chat app is white noise; it publishes key packages as relay events **[v]**. mdk is tied to the `nostr` crate's types, so it is a reference for how to structure the wrapper (create group, add members, process messages, confirm a commit before sending welcomes, storage traits with memory and sqlite), not a dependency.
- **K2 (recommended for the spike and v1): tickets travel with the traffic that already exists.** the friend request and accept (already relay-held and signed) carry a few tickets per device and one **last-resort** ticket; an invitation to a group carries the invitee's; whenever two devices talk directly, or inside the group once joined, they top each other up. the last-resort ticket may be reused, which weakens forward secrecy for that one join only, and avoids a deadlock when tickets run out. no new relay feature.

### 9.5 ordering of commits (the hard part), what others do, and the group log

the problem: mls needs every member to agree on one commit per epoch **[v: rfc 9750]**. if two devices change the group at the same moment, members could apply different commits and fork. something must break the tie; a relay that only holds blobs cannot. how real implementations handle it:

| who | how ordering is settled | usable for us? |
|---|---|---|
| **wire, xmtp (central backend)** | a server gives all commits one order; the first valid commit for an epoch wins and later ones built for the same epoch are rejected. xmtp adds "intents": every group operation is stored with its retry data, so a rejected commit is rebuilt against the new epoch and tried again, and a crash mid-commit resumes **[v]** | the server part no; the **intents bookkeeping pattern** yes (it is a design, documented at xmtp.org/protocol/intents) |
| **marmot (no server, nostr relays)** | every client applies the same deterministic rule: among competing commits for one epoch, the earliest timestamp wins, the lexicographically smallest id breaks ties, the others are discarded; commits must be confirmed before welcomes are sent **[v]** (its own discussion notes the rule "works perfectly until it doesn't", chiefly clock skew) | **yes as a rule** (a few lines), as the deterministic safety net |
| **openmls itself** | `fork-resolution` feature: helpers that re-add members whose state forked; members include the hash of the commit they merged in their next message so forks are noticed **[v]** | yes, a repair tool |
| **dmls (draft by the openmls maintainers)** | a proposed extension: keep old key material so commits can be processed out of order, at some cost to forward secrecy **[v]**; not something openmls ships today **[u]** | not now |
| **matrix, delta chat** | matrix has no production mls; delta chat uses openpgp, with no group commits to order | no help |

so no library hands us a ready solution for peer-to-peer relays, but there are three proven pieces to borrow, and our group log gives a fourth thing the others lack: a signed, deterministic order for membership changes.

the design, from least to most machinery:

1. **designated committer (avoid the race):** for each thread exactly one device commits at a time, chosen deterministically from the log (for a two-person thread, the lowest active device key; for a group, the lowest active admin device). other devices send proposals (add, remove, update) and the committer batches them. most races simply cannot happen.
2. **marmot's rule (decide the race deterministically):** if two commits for one epoch still appear (the committer was offline and the next one took over), every client picks the same winner: earliest timestamp, then smallest id; the loser is dropped and re-proposed.
3. **xmtp's intents (retry cleanly):** each pending operation is stored with its retry data so a rejected or dropped commit is rebuilt on the new epoch and a crash resumes.
4. **openmls fork-resolution (repair):** for the rare case where members did end up on different commits.
late application messages are readable by keeping a bounded number of past epochs; far-behind devices are re-added with a welcome.

for the spike: demonstrate 1 only (a single committer) and write 2 to 4 down as the integration plan with scenarios to test (two devices change at once; committer offline; a device offline for a week). this part needs a planner review before it ships.

### 9.6 rotation and post-quantum

- rotation is built into the protocol: each device sends an **update** (as a proposal committed by the committer) on a schedule (an interval, plus on demand after a suspected loss; matrix rotates by message count or age as inspiration), replacing its leaf keys and giving post-compromise security. tickets (key packages) are replenished the same way. old key material is deleted by openmls through the storage provider, so the storage must really delete.
- **post-quantum, plain words.** the risk is "harvest now, decrypt later": someone records encrypted traffic today and decrypts it when a quantum computer exists. only the key agreement part needs the hybrid (ml-kem plus x25519) to defend against that; signatures do not matter retroactively, so our ed25519 device keys stay. the hybrid suite (draft id 16) passed the same multi-device flow on the host (`[probe]`, not yet in wasm) with a one-constant change.

| | launch on classical `mls-1` | launch with the pq hybrid suite |
|---|---|---|
| protection of messages recorded today | none against a future quantum attacker | yes |
| suite maturity | standard ids, supported everywhere, the most-tested path | a draft: openmls hides it behind the `draft-ietf-mls-pq-ciphersuites` feature, and ids may change before it is final |
| size | small | a larger public key per device (about 1.2 kb more in each key package and update) and larger commits |
| if ids change or the suite is replaced | a thread must be re-created on a new suite, which is the same step as moving classical to pq | the same re-creation step, so no extra mechanism |
| deployed groups to migrate | none yet (nothing has launched) | none yet |

since nothing is deployed, the migration cost is low either way and the same mechanism (a new group with a new suite string, retire the old one) covers every change. so the choice is a risk call: protection now versus a draft suite. recommendation: the spike proves **both** suites with the same code and shared fixtures; the launch default is decided at integration (CHAT-1), defaulting to classical `mls-1` unless the draft has settled by then. the device keys and the credential do not change either way.

### 9.7 what a relay sees

per item: kind `haruspex:mls`, target device, sender device, size bucket, time held. not: whether it is a chat message, a commit or a proposal (private wire format), nor the thread's membership. welcomes are recognizable by shape. "hide the sender" remains a later option.

### 9.8 failure and downgrade (fail closed)

typed errors, each shown to the user as a clear state and never as silence: unknown suite string; suite not equal to the thread's pinned suite; thread unknown; no state (device was never added or state lost); removed from the thread; message from a past epoch beyond the retention; tampered or invalid message; credential binding invalid or device not in the allowed list; key package expired or none left. there is **no fallback to unsealed sending** when sealing fails, and the relay still refuses plain chat. a thread's suite is fixed by the group; changing it is only by a new group, never by a negotiation a relay could influence.

### 9.9 storage and the wasm boundary

- rust on desktop and cli: openmls's `StorageProvider`; either `openmls_sqlite_storage` (its own sqlite file; needs the libsqlite3-sys alignment the owner accepts) or our own adapter over sqlx in a `sqlite.rs` module. group state must be irrevocably deleted when openmls says so (that is how forward secrecy survives restarts); the book says openmls treats the store as trusted.
- browser: openmls's in-memory storage inside wasm, with the ts wrapper snapshotting it to indexeddb after each operation and restoring on start **[u: the snapshot format needs checking in phase 4]**; wire's core-crypto (an aes-gcm encrypted indexeddb keystore) and xmtp (opfs sqlite) are the reference designs. indexeddb is not secure erase, so deletion-based forward secrecy in the browser is best effort; stated, not hidden.
- secrets live in wasm memory and cannot be reliably zeroized; stated.

### 9.10 dependencies (exact, for approval), and where the code lives

all new, all mit unless stated. none is added to any manifest before approval.

where the code lives: the owner sees sealing as a core part of haruspex and is fine with it being a dependency of haruspex. the end state i propose is the same: the sealing module inside the `haruspex` crate behind a cargo feature (`seal`, on for apps that want sealed chat), so consumers that do not need it (for example the cli) do not pay for openmls in build time. **for the spike only** it lives in a new standalone crate, for one practical reason: other orchestrators are editing `lib/haruspex/rust` and its manifest at this moment, and a standalone crate cannot collide with them; moving it into haruspex behind the feature is a mechanical step at integration.

| where | package | version | license | why |
|---|---|---|---|---|
| rust | `openmls` | 0.10.0 | mit | the mls implementation; features `js` (wasm); `draft-ietf-mls-pq-ciphersuites` for the pq suite (the spike proves it) |
| rust | `openmls_rust_crypto` | 0.7.0 | mit | pure-rust crypto provider (uses `ed25519-dalek 3`, the same version we already use, `hpke-rs 0.8.3`, `chacha20poly1305 0.11`, `aes-gcm 0.11.1`, `x25519-dalek 3.0.0`) |
| rust | `openmls_basic_credential` | 0.7.0 | mit | signature key pair handling |
| rust | `openmls_traits` | 0.7.0 | mit | provider and storage traits |
| rust | `openmls_sqlite_storage` | 0.4.0 | mit | optional desktop and cli storage (rusqlite 0.41; alignment needed); not needed for the spike (in-memory storage is enough) |
| rust (wasm only) | `wasm-bindgen` | 0.2 | mit or apache-2.0 | the wasm boundary |
| tooling | `wasm-pack` and `wasm-opt` (binaryen) | already installed here; `lib/midden` already uses wasm-pack | | the wasm build |
| ts | none for W1 | | | our own wasm package plus a thin wrapper |
| ts (fallback W3 only) | `ts-mls` 2.0.0 and `@hpke/core` 1.10.1 | | mit | only if wasm is abandoned; classical suite only |

verified in the probe: these resolved and built together for wasm32 and the host, with one `ed25519-dalek 3.0.0`.

### 9.11 what we still write ourselves (estimates **[u]**, rust unless noted)

the credential and allowed-device check (about 50 lines with S1, 150 with S2); key package lifecycle (150); the thread manager over openmls: create, welcome, add, remove, send, open (300; the probe did the primitives in 110 lines including a test); committer rule, conflict handling and resync (300 plus scenarios); rotation scheduler (100); storage adapter (200); wasm bindings (300) and the ts wrapper (250); envelope, relay kind and typed errors (200 rust plus 100 ts); fixtures and conformance tests. roughly 2,000 lines of rust and 400 of ts, versus the 2,000+ per language estimated for two independent implementations. the protocol itself, the crypto and the ratchet tree are not ours.

### 9.12 phase 4 plan: a proof of concept, not an integration (only after approval)

the owner confirmed this is a spike: simple demos that prove the approach, not a working integration. scope:

- **built:** a standalone rust crate with a small api (create a thread, make tickets, add and remove devices, send, open, export and import state); host tests of the three-device scenario on both `mls-1` and the pq suite; the wasm build; a ts test that loads the wasm and runs the same scenario, so the browser path is proven in a real browser engine (headless chromium via the repo's existing test setup if it fits; at least node); a tiny runnable example (two devices chatting in one process, on the host and in the ts test); shared fixtures in `lib/haruspex/rust/fixtures/seal`.
- **described, not built:** the relay kind and envelope wiring, ticket distribution with friend requests (K2), the committer rule beyond a single committer, ordering safety nets, storage on disk or indexeddb, the app-facing consumer api (9.14).
- **fixtures:** mls is not deterministic from a seed, so the fixtures are recorded transcripts (tickets, welcome, commits, application messages, and the device state snapshots needed to replay) produced once by the rust reference. conformance in each language: restore each device from its snapshot, replay the transcript, read the expected plaintexts.
- **mutation checks:** a flipped bit in any message fails; an unknown or mismatched suite string fails closed; a credential for a device not in the allowed list is rejected; a removed device cannot read a message sent after its removal; a message for the wrong thread fails.
- plus a short note listing what CHAT-1 and the key publishing integration will need. fmt and lint scoped to the new files.

### 9.13 decisions for checkpoint 3 (after the owner's questions of round 3)

1. direction: mls through openmls, openmls compiled to wasm for the browser (approved by the owner already), glue written once in rust.
2. device keys: S1 (reuse the device key) for the spike and v1, with a version byte in the credential so S2 can follow.
3. key tickets: K2 (travel with friend and group traffic, plus a last-resort ticket), no new relay feature in v1; K1 (relay-held, marmot's way) later if needed.
4. ordering: the spike builds the single-committer flow only; marmot's rule, xmtp-style intents and openmls fork-resolution are the written integration plan, with a planner review before it ships.
5. post-quantum: the spike proves both suites; the launch default is decided at integration.
6. dependencies: the list above; the code lives in a standalone crate during the spike and moves into haruspex behind a `seal` feature at integration; gpl-3.0 `@wireapp/core-crypto` and the mit mdk and xmtp code are references only.
7. one-shot sealing stays a separate later card (see 9.14, which is also where app extensibility is planned).

### 9.14 consumer api and extensibility (requirement from the owner, not built in the spike)

the owner wants sealing to be a foundation that apps built on haruspex can use to extend haruspex data with their own portable, relay-able data, and that other things than chat may be sealed so relays can do more. design requirements recorded now so the spike's api does not block them:

- **app-defined content under a registered namespace.** a sealed message carries a `content_type` string (for example `haruspex:chat`, `myapp:playlist-share`) and opaque bytes. an app registers its namespace with one registry line, like the other extension points in the worker brief; haruspex never interprets app content.
- **two sealing shapes, one entry point.** `seal(to, content_type, bytes)` picks the shape from the recipient: an existing thread (an mls application message) or a one-shot seal to a person's active devices (hpke, for relay-held items, friend requests, backups and app data between people who share no thread).
- **the relay stays dumb.** it holds sealed items by kind and target under the existing policy and never sees the content type (inside the sealed bytes).
- **typed open results** (section 9.8) apply to app content too, so an app can show "cannot read: removed, expired, tampered".
- the spike's rust api should therefore take a content type and bytes everywhere, not text.

## 10. the proof of concept: expectations, and the path back into haruspex

owner (checkpoint 3): approved with the recommendations; start with openmls's post-quantum feature to see how stable it is; wants the poc expectations discussed and a clear path to integrate the spike back into haruspex. this section is that discussion. nothing is built until the owner confirms it.

### 10.1 what the poc must answer (the questions, not the features)

| # | question | how the poc answers it | what we report |
|---|---|---|---|
| Q1 | how stable is openmls's post-quantum support? | run the whole three-device scenario on the pq hybrid suite first; read openmls's changelog and the pq draft's status; try the pq suite with both crypto providers (`openmls_rust_crypto` and `openmls_libcrux_crypto`); check it in wasm | pass or fail per provider and target; the draft and feature status with sources; byte sizes of a key package, welcome, commit and application message (pq against classical); time per operation on the host and in wasm; a clear recommendation: usable at launch, usable behind a flag, or wait |
| Q2 | is the haruspex-shaped api small and does the ts boundary stay thin? | a small rust port (section 10.2) used by tests, an example and the wasm layer | the port's size, what the wasm layer needed, whether anything async or callback-based leaked across |
| Q3 | does it behave the same in the browser? | the same scenario in a real browser engine, not just node | pass or fail, bundle size, load and operation time |
| Q4 | what do shared fixtures look like for a stateful protocol? | a recorded transcript replayed by rust and by the ts-driven wasm | the transcript format, whether both replays agree byte for byte on the plaintexts |
| Q5 | does it fail closed with useful reasons? | mutation checks on the transcript and a removed device | the typed error table (section 9.8) actually produced |

### 10.2 what gets built (new files only, nothing existing changes)

- **a standalone rust crate, temporary and built to move** at `lib/haruspex/seal/` with its own `[workspace]` table so it neither joins the tomb workspace nor touches its manifest (same idea as `lib/midden`), its own `Cargo.lock`. the owner's balance: standalone only while it is a spike, trivially movable into haruspex, very isolated inside, and shaped like the existing haruspex modules. so the layout is:
  - `src/seal/` is **the module**: a complete haruspex-style module directory (`mod.rs` port with the four-part doc comment, `model.rs`, `error.rs`, `suite.rs`, `credential.rs`, `store.rs` port with a `memory.rs` adapter, the thread logic; at most ten files, `#[non_exhaustive]` public enums, constructors, no imports from anywhere but `crate::seal::*` and the openmls crates). it has **no dependency on the rest of haruspex**, so it can be included on its own.
  - `src/lib.rs` is one line (`pub mod seal;`) and `src/wasm.rs` is the wasm-bindgen layer, both outside the module.
  - moving it into haruspex is then: move the `src/seal/` directory to `lib/haruspex/rust/src/seal/`, add one `#[cfg(feature = "seal")] pub mod seal;` line and the feature and dependency lines to the manifest. nothing inside the module changes. the wasm crate keeps compiling the very same files with `#[path]` instead of depending on the whole haruspex crate (whose tokio, sqlx and iroh dependencies do not build for wasm), so there is one source of truth.
  - teardown is deleting `lib/haruspex/seal/` and the fixtures directory; no other file refers to it.
  - the port (written the way modularity.md asks): create a device from a key seed and identity; make tickets (key packages); create a thread; add and remove devices given an allowed-device list; join from a welcome; `seal(thread, content_type, bytes)`; `open(thread, bytes)` returning `{ content_type, bytes, sender }`; export and import the state; a `SealError` enum with the typed reasons.
  - the suite table (`mls-1` and the pq hybrid), the credential (version byte plus device key, S1) and the allowed-device check.
  - tests: the scenario on every suite, the mutation checks, a fixture generator, a conformance suite for the store port, and one runnable example: two devices of one person and one friend chatting in one process.
- **a ts-side check without new npm dependencies:** a node test script using node's built-in test runner against the wasm package (replays the fixtures and runs the scenario), plus a small static html page that runs the same scenario in a browser tab. i will use the browser tools here to run it in a real engine and report the result. no new packages in any `package.json`.
- **fixtures** in `lib/haruspex/rust/fixtures/seal/` (the directory the card names): recorded transcripts per suite plus the mutation list, read by the rust test and the node test.
- **this document**: a short integration note at the end (what CHAT-1 and the key ticket distribution need).

### 10.3 explicitly not in the poc

the relay kind and envelope wiring; ticket distribution inside friend requests; the committer rule beyond one committer; ordering safety nets; on-disk or indexeddb storage (in-memory state with export and import is enough); the app-facing consumer registry (9.14); the hpke one-shot seal; any change to the `haruspex` crate, the device log, the relay, the peer facade or the ui; any dependency in an existing manifest.

### 10.4 done checks and the kill criterion

- the three-device scenario (add two devices, send, read on both, remove one, a message after the removal is unreadable by the removed one) passes on the host for `mls-1` and the pq suite, and in wasm under node for both; the same scenario runs in a real browser for the pq suite (or the reason it cannot is reported).
- the rust and the node replays of the recorded transcripts agree; each mutation (one flipped bit, an unknown suite string, a device not in the allowed list, a removed device, the wrong thread) fails with the expected typed error.
- fmt and clippy clean for the new crate only; sizes and timings reported as numbers (**the owner set no size limit**: sizes are information, not a gate).
- **kill criterion (as the worker brief asks for spikes):** the pq suite must pass the scenario in wasm and in a browser. if it does not, the poc reports what blocks it, keeps the classical suite as the working path and recommends "pq later".

### 10.5 order of work (pq first, as the owner asked)

1. pq suite end to end on the host with both providers: scenario, sizes, timings, the openmls changelog and draft status for Q1. checkpoint: short report to the owner (stable enough or not) before more is built.
2. classical `mls-1` through the same code.
3. the port and typed errors, the mutation checks, fixtures.
4. wasm build, node test, browser run; sizes.
5. the integration note; fmt and clippy; the final report.

### 10.6 the wider context: where this fits in the haruspex plan

what the plan of record says today, and what this changes:

| plan of record (road-to-examples, X6) | after the spike |
|---|---|
| SEAL-spec scope fence: multi-recipient wrap of a random content key to per-device encryption keys announced by a signed statement; **no ratchet or forward secrecy; the group log decides recipients and sealing never tracks membership** | chat uses mls: the per-device "ticket" (key package) replaces the encryption key statement; forward secrecy and post-compromise security are now in; the group log still decides who may be a member, but mls tracks the keys of the members. the planner must update this decision |
| SEAL-1: ts and rust implementations against shared vectors | one rust implementation compiled to wasm plus recorded transcripts replayed by both; no second implementation to keep in sync |
| CHAT-0: direct unsealed 1:1, envelope with `suite: "none"`, a relay refuses chat kinds | unchanged and independent of the spike; the suite field is where `mls-1` or the pq suite string will go |
| CHAT-1: sealed threads, relay holds sealed items, refusal rule lifted for sealed suites only | the same, with kind `haruspex:mls`; needs tickets to reach friends (K2: carried in the friend request and accept) |
| GROUP-LOG-spec, GROUP-LOG, CHAT-2 | groups asap (owner): the committer rule is derived from the log; marmot's tie-break, xmtp-style intents and openmls fork-resolution are added here |
| consumers of SEAL: chat, relay-held friend requests, DEV2 backups | chat through mls; friend requests and backups through a one-shot hpke seal (new small card, section 9.14), which also becomes the app extension point |

proposed integration path (each is a card for the planner; the spike gives the evidence for them):

1. **SEAL-1 (rust, high):** move the crate into `haruspex` as a module behind a cargo feature `seal` (off by default, like `iroh` and `webauthn`), with the port doc comment, a `SealStore` port and its conformance suite (memory first, sqlite later; sqlx stays in sqlite modules, enforced by the architecture test), fixtures read by rust and ts, and the architecture test (`cargo test -p haruspex --features test-utils --test architecture`) green. the wasm build and its ts loader become an adapter behind a `seal` subpath export of `@freqhole/haruspex`; the ts layer has no protocol logic.
2. **SEAL-ONE (rust and ts, standard):** the one-shot hpke seal and the consumer registry (content types under namespaces).
3. **CHAT-0 (unchanged):** direct, unsealed, the envelope already has its suite field.
4. **CHAT-1 (rust and ts, high):** sealed 1:1 threads over relays: the relay kind and its policy, the credential check wired to the device log, tickets in the friend request and accept (this changes a signed friend statement: a wire change that needs a compatibility entry), typed open errors as i18n catalog keys, the relay refusal rule lifted for the sealed kind only. the single-committer rule.
5. **GROUP-LOG (planner spec) then CHAT-2:** the committer derived from the log, the tie-break rule, intents for retry, fork repair; group threads with no ui branch on member count.
6. **PQ-DEFAULT (decision card):** choose the launch suite from the spike's stability report and the draft's status.
7. **SEC review:** the strong review the plan already schedules, now of the glue (credential check, allowed-device list, committer rule, storage deletion), not of crypto primitives.

what to watch while integrating, from reading the repo: other orchestrators are editing `lib/haruspex/rust` and `ts/src/solid` today, so integration cards must be serialized with them; the `lib/haruspex/rust` crate is a tomb workspace member sharing the tomb `Cargo.lock`, so adding openmls changes the shared lock (the sqlite library alignment the owner accepts, and a wide dependency tree) which is why the feature flag matters; ts has no wasm today (the pwa bundle gains about 0.6 mb gzipped when sealing is on); the architecture test limits files per directory and where sqlx may appear; and all user-visible error text must come from the i18n catalog.

## 11. poc step 1 report: how stable is openmls's post-quantum support (Q1, host only)

measured on 2026-12-23 with a throwaway crate in `/tmp` (deleted afterwards; release build on the host, in-memory provider, three devices: a1 creates the group and adds a2 and b1 in one commit, a1 sends 100 bytes, a1 removes a2, a message after the removal is unreadable by a2). openmls 0.10.0, `openmls_rust_crypto` 0.7.0 and `openmls_libcrux_crypto` 0.5.0, feature `draft-ietf-mls-pq-ciphersuites`.

### results

| suite | rust-crypto provider | libcrux provider | key package | welcome (3 members) | add commit (2 adds) | remove commit | app message (100 B) |
|---|---|---|---|---|---|---|---|
| classical: `MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519` (1) | pass | pass | 270 B | 1,164 B | 979 B | 488 B | 246 B |
| classical: `..._CHACHA20POLY1305_...` (3) | pass | pass | 270 B | 1,164 B | 979 B | 488 B | 246 B |
| **pq hybrid: `MLS_128_MLKEM768X25519_AES128GCM_SHA256_Ed25519` (16)** | **pass** | **pass** | **2,640 B** | **9,267 B** | **9,274 B** | **3,947 B** | **246 B** |
| pq pure: `MLS_128_MLKEM768_AES256GCM_SHA384_Ed25519` (21) | pass | pass | 2,576 B | 9,219 B | 9,082 B | 3,900 B | 246 B |
| x-wing: `MLS_256_XWING_CHACHA20POLY1305_SHA256_Ed25519` (77) | **not supported** | pass | 2,640 B | 9,267 B | 9,274 B | 3,947 B | 246 B |
| ml-dsa signature suites (for example `..._MLDSA44`) | unsupported signature scheme in this configuration | same | | | | | |

every operation took under 2 ms in release on the host for every suite and provider (keygen about 0.05 ms, key package 0.15 to 0.5 ms, add 0.8 to 1.7 ms, join 0.7 to 1.6 ms, send 0.04 to 0.09 ms, open 0.1 to 0.2 ms, remove 0.3 to 0.9 ms). the difference between providers is noise at this scale.

what the numbers say:

- the pq hybrid suite works end to end, with **ed25519 signatures unchanged**, so our device keys and the credential need no change for pq.
- **pq costs bytes only at membership and key events, not per message:** an application message is 246 bytes in both. a key package grows about ten times (270 to 2,640 B), a welcome about eight times, an add commit about nine times.
- **relay payload cap:** `MAX_RELAY_PAYLOAD_BYTES` is 16 KiB today (`ts/src/relay/messages.ts`). a pq welcome for three members is 9.3 KB and grows with the group (the ratchet tree is inside it; only n = 3 was measured, so growth for larger groups is **[u]**, to be measured in the poc), so relay-held welcomes for larger pq groups will exceed the cap unless the cap is raised, the tree is delivered separately, or welcomes go direct. with tickets at 2.6 KB each, a friend request carrying a few tickets per device fits. groups asap makes this a real integration constraint.
- only the rust-crypto provider is needed for the poc (it also builds for wasm; the probe in section 5.1 proved that); x-wing needs the libcrux provider, which i did not try in wasm.

### stability evidence

- **the draft is late but still moving [v]:** `draft-ietf-mls-pq-ciphersuites-09`, mls working group, **submitted to the iesg**, intended status proposed standard, iesg state "evaluation: defer", iana review state "version changed, review needed", last updated 2026-12-23 (version -09 followed the ietf last call of -08). code points become final only after iana.
- **openmls has changed the pq wire twice in recent releases [v, its changelog]:** 0.10.0 (2026-11-23) changed how hpke keys are derived for ml-kem and x-wing (following draft-ietf-hpke-pq), so groups using them cannot interoperate with 0.9.x and old key packages and group state are unusable; and the unreleased main branch changes the pq code points to those of draft -08 (0x0010 to 0x0017, 0x0020 to 0x0022) instead of provisional ones, again breaking key packages and group state, with the explicit warning that "their code points may still change as the ietf draft changes". the classical suites are unaffected.
- the feature stays behind `draft-ietf-mls-pq-ciphersuites`, which is openmls's own statement that it is not stable.

### recommendation (to the owner)

- **(first reading, revised in 11.1 after the owner's question)** usable now behind a flag, not yet as a launch default. the suites work and are cheap at runtime; what is unstable is the wire identity (code points, key derivation), which has already broken compatibility between releases.
- therefore: pin exact openmls versions; store with every thread its **suite string and the library version** that created it; treat "a pq group made by an older release" as a thread to re-create (the mechanism the design already has: a new group on a suite string); never rely on a pq key package outliving a library upgrade; re-check at integration whether openmls has released the final code points and whether the draft has an rfc number.
- carry **the hybrid suite 16** in the poc (the hybrid keeps x25519 as a fallback if the lattice part is ever broken; it is the one supported by both providers) next to classical suite 1.
- still open for Q1 and measured in the next steps: wasm, a real browser, and group-size growth of the welcome.

### 11.1 discussion: is leaning into pq now the right call? (owner question, 2026-12-23)

the owner leans toward the bleeding edge and as much pq as possible now, because the pq apis will change whichever way we go and we will refactor later anyway; and asked whether the instability of the crate apis is really the concern. the honest answer, in steps:

1. **api churn is not the real concern.** a renamed function or a changed signature in openmls is a compiler error inside our own `src/seal/` module (the only code that touches openmls, because it sits behind our port). fixing it is mechanical and local. the owner is right: that refactor will happen either way.
2. **the real concern is wire and state compatibility.** the two openmls breaking changes were not api changes; they changed what goes on the wire and what is stored (hpke key derivation; code points). after such an upgrade, key packages and group state created before it are unusable, and devices on different versions cannot talk on those threads. that matters only once real groups and real tickets exist.
3. **"use an older version" does not buy stability.** older openmls releases have older pq drafts (also incompatible), so there is no stable pq to pin to. the only stable choice is classical. so the real options are: pq now, then absorb the churn until the draft is final; or classical now, then migrate to pq once, later, to a stable target.
4. **both paths need the same mechanism.** moving a thread to a new suite string, or to a new library generation, is "re-key the thread": a new group on the new suite with the same members, welcomed with fresh tickets. it is already in the design (9.6), and it is also the recovery path for a device that lost its state and the classical-to-pq migration. so it must exist at integration whatever we choose; pq now only uses it more often. the incremental debt of pq-now is therefore small if three things are done: our suite string identifies a **wire generation** (for example `mls-pq-1`, then `mls-pq-2`), a thread stores its suite and the library version that created it, and re-keying a thread is a normal operation, not a rescue.
5. **when does instability cost real money?** before launch it is almost free: the only groups are test groups. after launch it costs users a re-key event each time the wire changes. the expected number of such events: pq-now means zero to a few (every breaking change after launch), classical-now means exactly one (the migration) plus the chance that pq arrives late and users are on classical in the meantime. the counts are comparable; pq-now also covers recorded-today traffic ("harvest now, decrypt later") and means one code path to test from the start.
6. **what pq-now genuinely costs, beyond churn:**
   - **size:** tickets and welcomes are about ten times larger; the relay payload cap (16 KiB) limits relay-held welcomes to small groups. with groups asap this needs a decision at integration (raise the cap, deliver the tree separately, or deliver welcomes direct); the poc measures the growth by group size.
   - **newer code:** ml-kem implementations are newer than x25519 ones (rustcrypto's `ml-kem` 0.3.x; libcrux's is formally verified). the hybrid combiner means a bug in the lattice part cannot weaken the x25519 part if the combiner is sound; still more new surface for the strong review that the plan already schedules.
   - **interop:** peers on another openmls release do not interoperate on pq threads; haruspex's own version handling (versions module, the older and newer client demo) has to cover "pq generation".
   - **downgrade policy:** if a friend's tickets do not advertise pq, do we create a classical thread, wait, or refuse? see the question below.
7. **what i would do to keep the debt minimal:** exact version pins (`=0.10.0`), no git or unreleased openmls (no semver, cannot be published or reproduced); the openmls crates only imported inside `src/seal/`; the suite string and library version are data on every thread and ticket; a changelog and draft check is a recurring task at each openmls release (the planner can attach it to the dependency review); a test per suite so a bump that breaks one is caught at once; classical `mls-1` stays supported as the fallback and the test baseline.

**revised recommendation:** lean into pq. the poc carries both suites, defaults to the pq hybrid (`mls-pq-1`, suite 16, supported by both providers, hybrid so x25519 is the fallback if the lattice part is ever broken), keeps classical `mls-1` as the supported fallback, and builds the generation and re-key plumbing as part of the module so churn is a data change plus a re-key, not a refactor. it needs the planner's agreement at integration that pre-launch re-keys are expected and acceptable.

downgrade policy (needs the owner's decision): a thread's suite is chosen from the key packages of its members, which are signed and list the suites each device supports. options: (a) best mutually supported suite, shown to the user ("this thread is classical only"), never silently; (b) require pq: refuse to create the thread until every member offers pq; (c) a per-thread or per-app setting, default (a). recommendation: (a) with the setting from (c) available later.

## 12. poc results, and the integration note (phase 4)

built on 2026-12-23, new files only: `lib/haruspex/seal/` (the crate), `lib/haruspex/rust/fixtures/seal/` (two recorded transcripts), and this document. nothing existing changed (git shows only those three untracked paths from this work).

### 12.1 what exists

| path | what | lines |
|---|---|---|
| `seal/src/seal/` | **the module**, haruspex-shaped, 9 files, imports nothing from the rest of haruspex (no `crate::` path in it): `mod.rs` (four-part doc comment, the port), `device.rs` (the only file that touches openmls: create, add, remove, rotate, rekey, seal, open, export and import state), `model.rs` (envelope, ticket, opened, thread meta and their byte formats), `suite.rs` (the registry), `rotation.rs` (the pure planner and its unit tests), `credential.rs` (S1), `error.rs` (typed reasons), `store.rs` (the `SealStore` port and the memory adapter), `testing.rs` (the store conformance suite) | about 1,280 |
| `seal/src/wasm.rs` | the wasm-bindgen layer, bytes in and out, errors thrown as `"<code>: <message>"` | 192 |
| `seal/tests/scenarios.rs` | the scenarios, mutation checks, rotation, re-key, state, the welcome growth table | 523 |
| `seal/tests/transcript.rs` | records and replays the shared transcripts, and checks the replay notices a damaged fixture | 288 |
| `seal/tests/shared/checks.mjs`, `node/replay.test.mjs`, `browser/index.html` | one body of checks run by node and by a real browser page, no npm dependency | 182 |
| `seal/examples/two_devices.rs` | two devices of one person and a friend in one process | 90 |
| `rust/fixtures/seal/transcript-mls-1.json`, `transcript-mls-pq-1.json` | recorded transcripts (envelopes, device state snapshots, expected results, mutations with their typed errors) | 25 kb and 94 kb |

run it: from `lib/haruspex/seal`: `cargo test --features test-utils`; `cargo run --example two_devices`; `wasm-pack build --target nodejs --release --out-dir pkg-node && node --test tests/node`; for the browser, `wasm-pack build --target web --release --out-dir pkg-web`, serve `lib/haruspex` with any static server (for example `python3 -m http.server`) and open `/seal/tests/browser/index.html`. to re-record the fixtures: `SEAL_WRITE_FIXTURES=1 cargo test --features test-utils --test transcript`.

the port, as used: `Device::from_seed(seed, identity)`; `ticket(suite)`; `create_thread(suite, thread, now)`; `add_devices(thread, tickets, allowed)` returning a commit for the members and a welcome for the new devices; `remove_device`; `rotate(thread, now)`; `rekey(old, suite, new, tickets, allowed, now)`; `seal(thread, content_type, bytes)`; `open(envelope, allowed, now)` returning `Message | Commit | Joined | Removed`; `plan(thread, policy, now)` and the pure `plan_rotation`; `export_state` and `import_state`; `SealStore`; `SealError` with a stable `code()`.

### 12.2 results (the done checks)

| check | result |
|---|---|
| host tests (rust): 5 unit, 13 scenarios, 2 transcript | **20 pass**, on `mls-1`, `mls-pq-1` (the pq hybrid, current) and `mls-pq-2` (a stand-in for a next wire generation) |
| the three-device scenario (add two devices, send, read on both, remove one, a message after the removal is unreadable by the removed one) | passes on all three suites on the host, in wasm under node, and in a real browser |
| shared transcripts replay with the recorded results | rust: pass; wasm under node: **23 checks per transcript, pass**; browser: **23 checks per transcript, pass** (the browser was Chromium 150 inside the integrated browser, not Firefox or Safari) |
| mutation checks (rust, node and browser, on both transcripts) | a flipped bit in the suite, at the start, middle and end of the sealed body, an unknown suite, and another thread all fail closed with the recorded typed error; pq transcript: 4 `tampered`, 2 `malformed_envelope`, 4 `unknown_suite`, 2 `unknown_thread`, 1 `removed`; the unchanged message still opens afterwards (a failed open does not damage state) |
| the replay itself is checked | a wrong expectation, a flipped bit in a recorded envelope, and an unchanged envelope listed as a mutation all make the replay fail |
| `cargo fmt --check`, `cargo clippy --all-targets` (host and wasm32) | clean, 0 warnings (crate only) |
| kill criterion (pq must pass in wasm and in a browser; no size limit per the owner) | **met** |

### 12.3 numbers

- **welcome by group size** (host; envelope included; ticket 362 B classical, 2,735 B pq): classical 2, 3, 5, 10, 20 members: 959, 1,433, 2,313, 4,411, 8,539 B. pq hybrid: 5,606, 9,539, 16,152, 30,813, 58,868 B. an add commit is about the same size as the welcome. **the 16 KiB relay payload cap is crossed at 5 members for pq** (still fine classical up to about 35). about 2.9 kb per member for pq against 0.43 kb classical, so groups asap with pq needs a decision (raise the cap, deliver the tree separately, direct welcomes, or classical for large relay-held groups).
- **wasm:** 1.59 mb raw as built, 1.34 mb after `wasm-opt -Oz`, about 0.55 mb gzipped; classical plus pq suites in one binary. loads in about 10 ms in the browser.
- **time (wasm, in the browser, per operation):** ticket 1 to 1.8 ms, add two devices 6 to 7 ms, seal 0.6 ms, open 0.3 to 0.6 ms, remove a device 2 to 3.5 ms. pq costs about 1 to 2 ms more on add and remove. nothing is near a user-visible delay.
- **message sizes (100-byte payload with the content type, padded to 128):** 201 B classical, 204 B pq on the wire including our envelope header: pq does not change per-message size.

### 12.4 what the poc taught (things the design did not know)

1. **a retention window is a per-member setting, not a group setting.** a joiner built with the default join config keeps zero past epochs, so a late message from the previous epoch fails. the module now builds creator and joiner configs from one function (`RETENTION_EPOCHS`, 2). integration must carry this setting to every code path that joins.
2. **forward secrecy works as expected and is observable:** after three more rotations than the window, a stored message from the old epoch is unreadable even by a member who had the keys earlier (`past_epoch`); a duplicate delivery of an already-opened message is refused (`already_opened`), which makes relay duplicates harmless.
3. **a device that missed a commit needs its own reason.** it first surfaced as the wrong error; the module now returns `behind` ("a commit was missed"), distinct from `tampered` and `past_epoch`, and the device catches up when given the missing commit (tested). this is matrix's "unable to decrypt" lesson applied: typed reasons the ui can show.
4. **a welcome needs the ratchet tree extension** (found in the first probe), and **the welcome is the only way a device learns the group**, so its size is the group size.
5. **the openmls errors that matter are stable enough to map:** wrong epoch and "generation too old" to `past_epoch`, "secret already used" to `already_opened`, use after eviction to `removed`, anything else to `tampered`. only the openmls crates' public error types are named; the mapping lives in one function.
6. **the credential check does real work:** a sender not in the allowed list is refused even if the mls group still holds it, so removing a device from the device log takes effect before the removal commit arrives; a welcome whose members are not all allowed is refused.
7. **wasm packaging detail:** `wasm-pack`'s own `wasm-opt` step rejects the bulk-memory instructions rust emits (disabled in the crate metadata); run `wasm-opt` separately with `--enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int --enable-mutable-globals`. openmls needs its `js` feature on wasm for randomness and time (set only for the wasm target).

### 12.5 decisions taken inside the poc (marked as the worker brief asks)

- `decision taken:` dev-dependencies `serde_json` and `hex` (both already dependencies of the haruspex crate) for the fixtures, and a direct `ed25519-dalek 3` dependency (the same major haruspex uses) to derive the device public key from the seed; `thiserror` was not added (the error type implements `Display` by hand).
- `decision taken:` the store port is synchronous and snapshot-based (one opaque snapshot per device) for the poc; integration will want an async port with the sqlite and indexeddb adapters behind the same conformance suite.
- `decision taken:` the suite registry carries a third entry `mls-pq-2` (suite 21, a pure ml-kem suite) only so a pq-to-pq re-key is exercised now; integration replaces it with the real next generation when there is one.
- `decision taken:` the thread's retention window is a constant (2 epochs) and application messages are padded to 128-byte buckets; both are knobs to expose as options at integration.

### 12.6 what is described, not built (unchanged from 10.3)

the relay kind and envelope wiring; ticket distribution inside friend requests (K2); the committer rule beyond a single committer (the poc merges a commit as soon as it makes it; integration confirms delivery first), marmot's tie-break, xmtp-style intents and fork repair; disk and indexeddb storage; the consumer registry and the hpke one-shot seal; last-resort tickets; proposals (the poc commits directly); a policy for "require pq"; anything in the existing haruspex crates.

### 12.7 integration note: what CHAT-1 and the key publishing need, and how the module moves

moving the module (mechanical, about an hour):

1. move `lib/haruspex/seal/src/seal/` to `lib/haruspex/rust/src/seal/`; add `#[cfg(feature = "seal")] pub mod seal;` to `lib.rs`; add a `seal` feature and the dependency lines (`openmls`, `openmls_rust_crypto`, `openmls_basic_credential`, `openmls_traits`, exact pins; `ed25519-dalek` is already there) to the haruspex manifest, optional and behind the feature. nothing inside the module changes (it has no `crate::` imports and takes the clock and the allowed list as parameters).
2. keep the wasm layer as its own tiny crate (the haruspex crate's tokio, sqlx and iroh do not build for wasm) that compiles the very same files with `#[path = "../rust/src/seal/mod.rs"]`, so there is one source of truth; the `ts` package gets a `seal` subpath export that loads the wasm, and `check:schemas`, layering lint and the subpath list need one entry each.
3. add the module to the architecture test's expectations (files per directory is 9 of 10, sqlx stays out of it) and run `cargo test -p haruspex --features test-utils,seal --test architecture`.
4. delete `lib/haruspex/seal/` and the poc-only `mls-pq-2` entry if the real next generation exists.

what CHAT-1 needs on top: the relay kind `haruspex:mls` and its policy (the old rule, plain chat is never held, stays); tickets in the friend request and accept (a change to a signed friend statement and so a compatibility entry), refreshed over direct contact and inside the thread; the allowed-device list derived from the device log and passed to every `add_devices` and `open`; an async `SealStore` with sqlite and indexeddb adapters (forward secrecy depends on deletion being real: the store must delete what openmls deletes); the committer rule and the confirm-before-merge step; typed errors as i18n catalog keys (`past_epoch`, `behind`, `already_opened`, `removed`, `not_allowed`, `tampered`, `unknown_suite`, `suite_mismatch` and the rest); the rotation scheduler calling `plan` on a timer and acting on `Update` and `Rekey`; the version policy (`version::evaluate_peer`) extended so an unsupported seal generation is a typed verdict, with the suite string carried as a feature string like `relay-items`; and the relay payload decision for large pq welcomes (12.3).

what key publishing needs: devices must publish tickets for **each supported suite** (current and fallback), so a re-key does not wait for a friend to come online; ticket counts and a last-resort ticket per suite; and the suite status table (`Current`, `Supported`, `Retired`) as the single place a deprecation is declared.

### 12.8 for the planner

the plan of record said no ratchet and no forward secrecy and that sealing never tracks membership; both change (section 10.6). cards to add or reshape: SEAL-1 (move the module as above, with the async store and conformance), SEAL-ONE (hpke one-shot seal plus the consumer registry), CHAT-1, GROUP-LOG then CHAT-2 (committer, tie-break, intents, repair), PQ-DEFAULT (decision, default is `mls-pq-1` now; recheck openmls code points and the draft at integration), SEC (a strong review of the glue: credential check, allowed list, committer, storage deletion). open decisions for the owner at integration: the relay payload cap versus pq welcomes; the downgrade policy (recommended: best mutual suite, shown to the user, a require-pq setting later); how often to rotate (`update_every_ms`) and the retention window.

## sources

repository: the files named inline. external, all on 2026-12-23:

- npm registry (`npm view`): `@hpke/core`, `@hpke/common`, `@hpke/dhkem-x25519`, `@hpke/chacha20poly1305`, `@hpke/hybridkem-x-wing`, `@hpke/ml-kem`, `ts-mls`, `@noble/ciphers`, `@noble/post-quantum`, `age-encryption`, `@kinsh/vodozemac-wasm`, `@matrix-org/matrix-sdk-crypto-wasm`.
- crates.io api: `hpke`, `openmls`, `openmls_rust_crypto`, `openmls_libcrux_crypto`, `openmls_sqlite_storage`, `openmls_traits`, `vodozemac`, `matrix-sdk-crypto`, `x-wing`, `ml-kem`, `age`, `sqlx-sqlite`, `rusqlite`.
- web: hpke-js and rust-hpke readmes; draft-ietf-hpke-pq; openmls book pages (key packages, add members, processing messages, persistence) and `docs.rs/openmls/0.10.0` ciphersuite list; openmls blog posts (audit 2026-05-27, post-quantum 2024-04-11); ts-mls readme and docs listing; marmot / white noise docs (mls over nostr relays); delta chat blog (2026-03-31); least authority vodozemac audit (2022-03-30) and matrix.org announcement; element engineering "how encryption works in matrix" (msc4268); the cure53 nip-44 audit and paulmillr/nip44; noble-ciphers readme.
- **[probe]:** a throwaway crate in `/tmp` resolving `openmls 0.10`, `openmls_rust_crypto 0.7`, `openmls_sqlite_storage 0.4`, `ed25519-dalek 3` and `sqlx 0.9`; plus `cargo tree --locked --offline -i libsqlite3-sys` in the workspace (read-only). the probe directory was deleted.
- round 3 (same day), web: wire's core-crypto readme (mls and proteus, wasm bindings, indexeddb keystore); libxmtp and the xmtp browser sdk readme (openmls in wasm, opfs sqlite); the openmls wiki page "webassembly" (the `js` feature); the openmls book (fork resolution); rfc 9750 (mls architecture, ordering of commits); registry lookups for `@wireapp/core-crypto`, `@xmtp/wasm-bindings`, `@xmtp/browser-sdk`, `mls-rs`, and the openmls crate feature list.
- **[probe], round 3:** a second throwaway crate in `/tmp` (deleted afterwards) with `openmls 0.10`, `openmls_rust_crypto 0.7`, `openmls_basic_credential 0.7` and `wasm-bindgen`: a three-device add, send and remove flow on the host, the same flow with the post-quantum suite, wasm32 release builds and their sizes, and a run of the wasm package under node. numbers are in section 5.1.
- round 4 (same day), web: marmot mip-03 and "fork scenarios in marmot" (commit tie-break rule), xmtp.org "intents" and "epochs" (backend ordering, retry), the dmls draft (phnx-im.github.io/dmls-spec), registry lookups for `mdk-core`, `mdk-storage-traits`, `mdk-memory-storage`, `mdk-sqlite-storage`.
- **[u] items:** hpke-js and age maintainers and audit status, openmls wasm api shape, wire and keybase history, glue-size estimates, webcrypto x25519 behavior; check before checkpoint 3 or before any dependency is added.

version note: our ts package pins `@noble/curves ^1.9.7` and `@noble/hashes ^1.8.2`; `ts-mls` and `age-encryption` expect noble 2.x for some suites, so any choice must be reconciled with that pin so two majors do not ship together.
