# gaps

## target demo: one web app, two people

the target is one browser implementation, usable as a website or installed PWA, plus Tauri and CLI apps. the target is the sequence through demo 4: nancy uses Tauri and the PWA as linked devices, fritzi uses the website as an independent identity, and rollo joins on the CLI. across demos 1-4 it verifies friendship, profile and access behavior, device linking, and version policy. chat starts after demo 4, direct-only and unsealed, as a two-person thread; relays never hold plaintext chat. sealed chat may ride relays only after CHAT-1. general file transfer is parked for reliquary; profile images travel inline, with the 1,474,560-byte limit tracked by AVATAR-1.

## gap status

| id | status | evidence | slice |
| --- | --- | --- | --- |
| library-peer-core-ts | fixed | [peer/api.ts](../ts/src/peer/api.ts), [core/scenarios.test.ts](../ts/src/peer/core/scenarios.test.ts), [devices.test.ts](../ts/src/peer/devices.test.ts) | - |
| library-peer-core-rust | fixed | [peer/core/tests.rs](../rust/src/peer/core/tests.rs), [service/relay/tests.rs](../rust/src/social/service/relay/tests.rs) | - |
| library-device-link-ts | fixed | [link.test.ts](../ts/src/devices/link/link.test.ts), [link-host.test.ts](../ts/src/peer/link-host.test.ts), [statement.rs](../rust/src/devices/statement.rs) | - |
| library-version-policy | fixed | [version.test.ts](../ts/src/version/version.test.ts), [version/tests.rs](../rust/src/version/tests.rs) | - |
| app-registration | fixed | [hello-cli/src/main.rs](hello-cli/src/main.rs), [hello-tauri/src-tauri/src/runtime.rs](hello-tauri/src-tauri/src/runtime.rs) | - |
| file-transfer | obsolete | [road-to-examples.md#parked](../../../docs/haruspex-road-to-examples.md#parked): general file sharing is parked for reliquary; avatars are inline | - |
| L2a | open | [hello-pwa/src/web.ts](hello-pwa/src/web.ts), [hello-pwa/src/ui.tsx](hello-pwa/src/ui.tsx), [transport/ports.ts](../ts/src/transport/ports.ts) | L2a -> EX1a (demo 1): midden node-key scheme table, fail closed, no adapter-level Ed25519 assumption |
| L2b | open | [peer/ports.rs](../rust/src/peer/ports.rs), [iroh_transport.rs](../rust/src/protocol/iroh_transport.rs), [hello-cli/src/main.rs](hello-cli/src/main.rs) | L2b -> EX1a (demo 1): iroh node-key scheme table, fail closed, no adapter-level Ed25519 assumption |
| L2d | open | [protocol/service/mod.rs](../rust/src/protocol/service/mod.rs), [transport/ports.ts](../ts/src/transport/ports.ts) | L2d -> EX1e (demo 5): signed bind for WebSocket; HTTP peer traffic is WebSocket, not REST |
| L2e | open | [peer/ports.rs](../rust/src/peer/ports.rs), [transport/ports.ts](../ts/src/transport/ports.ts) | L2e -> EX1e (demo 5): WebSocket transport |
| L2f | open | [hello-pwa/src/web.ts](hello-pwa/src/web.ts), [hello-tauri/src-tauri/src/runtime.rs](hello-tauri/src-tauri/src/runtime.rs) | L2f -> EX1e (demo 5): composite routing between WebSocket and iroh |
| AVATAR-1 | open | [profile.ts](../ts/src/social/profile/profile.ts), [fields.rs](../rust/src/social/profile/fields.rs) | AVATAR-1 -> EX1b (demo 2): raise the current 524,288-byte bound and update derived limits |
| CARD-1 | open | [profile-card.tsx](../ts/src/solid/ui/people/profile-card.tsx), [profile-card.stories.tsx](../ts/stories/components/people/profile-card.stories.tsx) | CARD-1 -> EX1b (demo 2): one person, lychgate, and group presentation |
| CHAT-0 | open | [peer/api.ts](../ts/src/peer/api.ts), [hold.test.ts](../ts/src/peer/core/relay/hold.test.ts) | CHAT-0 -> EX1e (demo 5): direct-only unsealed two-person threads; relay must refuse chat |
| PROF-1 | open | [peer/api.ts](../ts/src/peer/api.ts), [hello-haruspex/src/web.ts](hello-haruspex/src/web.ts) | PROF-1 -> EX1b (demo 2): profile editing and disclosure |
| ACCESS-1 | open | [peer/api.ts](../ts/src/peer/api.ts), [hello-haruspex/src/ui.tsx](hello-haruspex/src/ui.tsx) | ACCESS-1 -> EX1c (demo 3): consent request, review, grant, and revoke |
| SEC-1 | open | [peer/api.ts](../ts/src/peer/api.ts), [hello-tauri/src/ui.tsx](hello-tauri/src/ui.tsx) | SEC-1 -> EX1d (demo 4): identity and device security operations |
| VER-1 | open | [version.test.ts](../ts/src/version/version.test.ts), [hello-pwa/src/web.ts](hello-pwa/src/web.ts) | VER-1 -> EX1d (demo 4): per-app policy and a pinned older client |
| LYCH-1 | open | [hello-tauri/src-tauri/src/runtime.rs](hello-tauri/src-tauri/src/runtime.rs), [hello-cli/src/main.rs](hello-cli/src/main.rs) | LYCH-1 -> EX1c (demo 3): reusable account hosting |
| A1c | open | [peer/core/mod.rs](../rust/src/peer/core/mod.rs), [devices/link/mod.rs](../rust/src/devices/link/mod.rs) | A1c -> EX1d (demo 4): resolve Rust peer senders to identities and route device link and sync |
| EX1a | open | [hello-pwa/src/web.ts](hello-pwa/src/web.ts), [hello-tauri/src-tauri/src/runtime.rs](hello-tauri/src-tauri/src/runtime.rs), [hello-cli/src/main.rs](hello-cli/src/main.rs) | EX1a (demo 1): rebuild all three apps on Peer and live transport |
| EX1b | open | [hello-pwa/src/ui.tsx](hello-pwa/src/ui.tsx), [hello-tauri/src/ui.tsx](hello-tauri/src/ui.tsx) | EX1b (demo 2): profile, presence, nearby discovery, and shared presentation |
| EX1c | open | [hello-haruspex/src/ui.tsx](hello-haruspex/src/ui.tsx), [hello-haruspex/src/web.ts](hello-haruspex/src/web.ts) | EX1c (demo 3): consent, knocks, groups, and account hosting |
| EX1d | open | [hello-pwa/src/ui.tsx](hello-pwa/src/ui.tsx), [hello-tauri/src/ui.tsx](hello-tauri/src/ui.tsx), [hello-cli/src/main.rs](hello-cli/src/main.rs) | EX1d (demo 4): security, linked devices, versions; no chat |
| EX1e | open | [hello-pwa/src/ui.tsx](hello-pwa/src/ui.tsx), [hello-tauri/src/ui.tsx](hello-tauri/src/ui.tsx) | EX1e (demo 5): direct chat and WebSocket route |
| SEAL-1 | open | [peer/api.ts](../ts/src/peer/api.ts), [social/core/model.rs](../rust/src/social/core/model.rs) | SEAL-1 -> CHAT-1 (X6, after demo 4): shared sealed-envelope implementation and vectors |
| CHAT-1 | open | [peer/api.ts](../ts/src/peer/api.ts), [relay/hold.test.ts](../ts/src/peer/core/relay/hold.test.ts) | CHAT-1 (X6): only sealed suites may be relay-held; unsealed chat stays direct-only |
| CHAT-2 | open | [peer/api.ts](../ts/src/peer/api.ts), [group/store.rs](../rust/src/group/store.rs) | CHAT-2 -> EX1f (demo 6): sealed group threads on the membership log |
| GROUP-LOG | open | [group/store.rs](../rust/src/group/store.rs), [peer/api.ts](../ts/src/peer/api.ts) | GROUP-LOG -> CHAT-2 and EX1f (demo 6): signed membership log |
| FED1 | open | [group/store.rs](../rust/src/group/store.rs), [peer/api.ts](../ts/src/peer/api.ts) | FED1 -> EX1f (demo 6): instance trust and group credentials |
| EX1f | open | [peer/api.ts](../ts/src/peer/api.ts), [group/store.rs](../rust/src/group/store.rs) | EX1f (demo 6): group threads and instance demo |

## profile and consent walkthrough

show profile creation and editing, avatar bytes within the target cap, namespaced extensions, disclosure, and app consent through request, review, grant, and revocation. app registration is metadata, not permission. distinguish consent from account login, friendship, and device enrollment; consent does not erase data already cached by another app. see [social API](../docs/social-api.md), [access and sharing](../docs/access-and-sharing.md), and [identity](../docs/identity.md). this walkthrough remains open across PROF-1, ACCESS-1, AVATAR-1, EX1b, and EX1c.

## mixed versions walkthrough

run pinned older and current clients in both directions using real policies and codecs; show compatibility, unsupported data handling, and refusal after a version is retired. distinguish message, record, extension, and live-feature versions, and never retry below a minimum. see [protocol compatibility](../docs/compatibility.md) and [version policy](../docs/README.md). this walkthrough remains open across VER-1 and EX1d.
