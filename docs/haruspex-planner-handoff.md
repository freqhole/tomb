# planner handoff (for a new thread)

written 2026-12-22 by the outgoing planner thread. paste this file's path into the new thread and say "you are the haruspex planner; read docs/haruspex-planner-handoff.md first". this doc is for the owner and the planner only; never suggest committing planning or backlog docs (the owner said so; it is also a saved memory).

## the job

the owner (edwardsharp) is extracting user, auth, social and identity logic into `lib/haruspex/` (rust and ts), later integrated into grimoire, skein, charnel and spume. the planner writes contracts and cards, reviews risky code (authorization, signing, wire formats), keeps the ledger, and gives the owner short briefs to paste into cheaper orchestrator agents. the owner dispatches the agents and runs all git commands. the planner does not write library code (small doc and contract edits are fine).

## standing rules (also in the worker brief and saved memories)

- never run git mutation commands; the owner commits per card. no changesets. agents print `commit message:` as the last line.
- edit only with the edit and create tools; never write file contents from bash (no heredocs, no sed -i, no python writers). a bash read in the same batch as an edit can be stale. create a folder before a file inside it.
- never edit an existing migration; new migrations are new files with a comment header and no `.md` references. code comments never reference `.md` files.
- lowercase prose, no emojis, never the word "native". no ssr. no new third-party dependency without the owner's approval (crypto especially). avoid dynamic `import()`.
- state the effort level (Standard or High) with every brief. keep briefs short: they point at cards in docs/haruspex-handoffs.md.
- do not over-engineer policy or invent interactive ui. reuse existing settings and components first; ux is critical and the owner wants to see it running before guiding it.
- the owner is a person with limited time to read: keep replies short, lead with what to do, and ask one clear question when needed.
- use the strong model sparingly (one crypto review of sealing code, one design run if a rule needs a model check like the device rule); everything else is Standard or High Fusion.
- compile-time sqlx macros are parked (E34); runtime queries are fine in lib/*.

## doc map

- `docs/haruspex-road-to-examples.md`: plan of record (decisions, transport strategies, access spec, order).
- `docs/haruspex-handoffs.md`: ledger at the top, orchestrator briefs, and every card as a spec. delete cards once accepted. the "OLD LEDGER" section and cards marked superseded or held are stale: prune them first (see "first actions").
- `docs/haruspex-worker-brief.md`: rules every agent reads (code shape, folders, text and catalog, lanes, report format).
- `docs/haruspex-storybook-backlog.md`: run log, emergent log (E-rows), the authority rule v1 spec, flows.
- `docs/haruspex-backlog.md`: older plan (goals, DEV1 and L1 specs, lanes); the road doc supersedes its order.
- `docs/haruspex-privacy-and-discovery.md`: agreed direction only; discovery is an open question.
- `docs/haruspex-cutover-plan.md`: grimoire cutover (W1 done except mobile, parked as E47). `lib/haruspex/examples/GAPS.md`: refreshed gap table. `lib/haruspex/docs/*.md`: library docs.
- `lib/haruspex/ts/tools/authority-model/`: the executable device-authority rule (needs Node 22.18+).

## lanes and effort

Standard: one concern, a pattern to copy, an exact file list, a hard oracle. High: design judgment, cross-language work, signing or authorization. every card starts with "verify first", has a mutation check where behavior matters, and a "stop and ask if" clause. agents have repeatedly stopped correctly on a false assumption: treat a stop as information, fix the card, answer in one short reply.

## state at 2026-12-22 22:00

done (accepted): device authority rule v1 (ts and rust), device link, sync, device activity, first-run link host, device facade; rust peer core at 38 of 38 shared scenarios; relay, presence, reachability, avatar cap, midden and iroh transports, real clock and ids, the generic bridge (`PeerBridge` and `createRemotePeer`), connected `SocialPanel` with a live story, profile (ts), avatar exchange (ts), version gate (ts), shared presentation card, reusable lychgate hosting, setup guard for existing data (grimoire, cli, charnel, rathole).
running: nothing. both BRIEF-D and RUST-PARITY reported and were accepted (see the ledger in docs/haruspex-handoffs.md). the owner is running the apps; read their reactions first. small follow-ups BRIEF-I (BUILD-1 library build fix, CLI-TRIM) may or may not have been sent: ask.

## decisions that shape everything (do not relitigate without the owner)

- transport authentication is a per-transport strategy: node-key (iroh, midden) through one mapping table per language, signed bind for websocket (specified, held); no code assumes ed25519 (post-quantum is coming); the suite is tagged in every signature.
- chat is direct and unsealed first; a relay never holds chat; sealing (SEAL) later with a strong review of crypto; the envelope is built for sealing from day one; groups and multi-admin need the signed group log (GROUP-LOG, shared with FED1), a sidebar track.
- general file transfer is parked for reliquary; images ride as a hash with a small fetch exchange; avatar cap 1,474,560 bytes.
- identity is named by its genesis key; any active device may add or remove devices; removal is final; the recovery key must not be a device key (DEV2, parked).
- hub is renamed lychgate; "hub" and "instance" must not mean a special relaying peer (N1b parked).
- mobile restore and repair flows are not built (E47).
- examples: three realistic apps (a user invents an identity), thin (about 200 lines of app code), the ui is `<SocialPanel />`; a separate clearly labeled mock-network demo with the cast (nancy, sluggo, fritzi, rollo, ...) comes later through a shared language-agnostic world and simulator (WORLD-spec not written); tauri code is two tiny files through the generic bridge so electron or any shell is the same.
- access spec (knocks with a `knocks` setting, groups with one owner, app consent through `peer.as(app)`) is in the road doc; cards ACCESS-1 and ACCESS-1r are written but waiting for owner feedback.

## open questions and known gaps

- people-in-common discovery: the owner wants the receiver to discover how a requester connects to their network through the network, not self-announced. needs a ux-first design (static storybook stories, then a model). the reserved presence audience `network` and a pull-based one-hop question are the likely shape.
- POL-1 (make existing privacy settings visible and changeable, plus a first-run question) is written but should wait for the owner's reaction to the running apps.
- the first direct friend request is not version-checked before hello; own `ext` namespaces do not sync to sibling devices; nothing requests a friend's profile when they come online; `peer.relayMarker` has no owning card.
- storybook is not truly done: many stories are `previewOnly` with `needs: peer.*` markers (about 14 capabilities); an audit mapping each to its card was offered, not run.
- E43 (cold derivation cost, resolved by a memoized verifier for ts only), E44 (a flaky ts test under load), E45 (setup versus storage-move race), tools/authority-model and tools/capture-assertion files uncommitted.
- candidates the owner may decide are unwanted once they see the apps: avatar fetch exchange, device activity records, version gate, profile disclosure policy, the `knocks` setting.

## first-run and empty states (owner, 2026-12-22): apps never create an identity on their own

the hello apps must not generate a key or identity at startup. a fresh app shows an empty state and a first-run flow; nothing is created (no iroh key, no identity record, no peer, no transport, no storage beyond what the choice needs) until the user commits to creating an identity (name, optional bio and avatar, the privacy questions from POL-1) or connects an existing one (link from another device, restore later). this includes the pwa: no midden node and no key before the commit.

what exists: `src/solid/ui/first-run/` (first-run component and presence step), the F1 story `stories/scenarios/first-run/identity-setup.stories.tsx` (previewOnly, needs `identity.onboarding` and `identity.restore`), the link host (`createLinkHost`, `createPeerFromLink`) for "connect an existing identity", and the rust and ts peers which are created only after an identity exists. what is missing: an app-level state machine (`no identity -> choosing -> creating -> ready`), the empty states of the panel and each app shell, and the stories for all of them.

work, in this order (planner writes the cards in the new thread; effort High for the first, Standard for the rest):
1. **FIRSTRUN-1 (High, ts, with a rust twin for cli and tauri):** a small `bootstrap` contract: `Bootstrap` with `state()`, `createIdentity({ name, bio?, avatar? , posture? })`, `connectExisting()` (opens a link offer), and `ready()` returning the peer. the identity key is generated only inside `createIdentity`. storage is checked (an existing identity is opened, never overwritten; same rule as the grimoire setup guard). the rust side exposes the same through the bridge method table so a shell stays two functions.
2. **FIRSTRUN-ui (Standard, storybook lane, in step):** make the F1 story live on the bootstrap (not previewOnly), plus stories for: empty app, choosing, creating with a validation error, connecting an existing device, "an identity already exists here", and the panel's empty states (no friends, no requests). both themes, axe clean.
3. **EX1 follow-up:** the three apps adopt the bootstrap; the first screen is the first-run flow; `make clean-data` is the way to see it again.

until then the apps already dispatched (BRIEF-D) may create an identity on start; that is accepted as temporary and called out as a known gap in their report.

## storybook must not drift from the apps

rule for every card that touches a component or a flow the apps use: the card updates the matching story in the same change, and a story that is `previewOnly` for a capability that now exists is made live or deleted. the planner audits `previewOnly` stories and `needs:` markers (about 14 capabilities) once after demo 1 and maps each to the card that provides it. the apps and the storybook share components (`SocialPanel`, view-models), so the check is: if the app can do it, a live story can; if only the story can, the story is wrong.

## first actions for the new planner

1. read the two running reports (BRIEF-D, BRIEF-H) when the owner pastes them; accept or send back; update the ledger. check specifically whether the apps create an identity at startup (they must not; see "first-run and empty states").
2. prune docs/haruspex-handoffs.md: delete the OLD LEDGER section, accepted cards, and superseded or held POL-1 and CTX-1 text (do it only when no agent is running, since agents read that file).
3. ask the owner to run the apps and send reactions; turn those into small fixes and ux decisions before any new library card.
4. then, in the owner's order: FIRSTRUN-1 and FIRSTRUN-ui (apps never create an identity unasked), Rust apps parity gaps, POL-1, ACCESS-1, the world and simulator (WORLD-spec, owner approved the shape: language-agnostic world file, real peers as bots, runners in rust `testing/world` and ts `testing`), A1c (rust devices), then the sidebar.
