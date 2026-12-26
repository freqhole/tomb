# haruspex finish plan (2026-12-19)

**this is the one plan for the remaining work.** everything else in `docs/` about the haruspex extraction is history or reference: [haruspex-social-extraction-plan.md](./haruspex-social-extraction-plan.md) (the long plan, with the reasoning and the use cases U1 to U12), [haruspex-social-tasks.json](./haruspex-social-tasks.json) and the generated status (the old 140-card inventory), [haruspex-cards/](./haruspex-cards/) (the old cards). nothing in them needs to be reconciled any more: whatever a module below does not list is **done, superseded or deferred**.

## the finish line

1. the core is finished and stable in both languages: records and versions, the wire format, extensions, the policy, key rotation. each has shared fixtures, a public-surface snapshot and a compat corpus per release.
2. skein's friend, relay, accept and knock code is deleted and replaced by haruspex; skein's social state lives in sqlite and IndexedDB. automerge stays for canvas content only.
3. the headless social panel runs in skein, charnel and spume, with the inbox and the share modal on top.

## the taxonomy rule (what is core, what is policy, what is `ext`)

a field or behavior goes in exactly one layer. ask the questions in order:

| layer | test | where it lives | how it changes |
| --- | --- | --- | --- |
| **core** | an engine decision or an authorization depends on it, **or** two apps built apart must read it identically to interoperate (ids, keys, direction, status, deadlines, `rev`, roles, scope kinds) | the format and engine modules | rarely; a breaking change is a new kind or a new `v`, never an edit in place |
| **policy** | it tunes behavior and a person or an app may want a different value (limits, ttl, who may ask, who sees what) | the policy module, as versioned data with a default | additive fields with defaults; no migration |
| **`ext`** | everything else: presentation, app-specific data, experiments | a namespace owned by whoever defined it | the namespace carries its own `v`; replacing it is a file swap |

**accent color is `ext`** (decided, see T2). it is presentation: no engine decision or authorization reads it. what makes it look core is that it already shipped on the profile wire messages and `PeerProfile`; that legacy field is **frozen as is**, and one shim file maps it to and from the namespace below. no new record, wire kind or policy field carries accent.

## `ext` as the plugin mechanism (how a new field reaches every app)

today `ext` is a bag that is preserved and bounded. what it needs, and the first job of the format module, is a small **namespace registry** so a new field can be dropped in as one file:

```text
ExtSpec {
  namespace: "presentation",        // owned and versioned by whoever defines it
  v: 1,                             // the namespace's own version
  carried_by: [profile, friend-request, friend-accept, knock-request, inbox-item],
  default_audience: friend,         // the policy may override per audience
  max_bytes: 4096,                  // policy may lower it, never raise past the global bound
  schema + migrate(from_v)          // used only by apps that understand it
}
```

how a field propagates, in order:
1. **carriage:** a record or message of a kind in `carried_by` carries the namespace. an unknown namespace on a known kind is preserved verbatim (R4) and relayed according to `relay.namespaces` (default pass-through).
2. **disclosure:** `profile.disclosure` names fields by their name (`name`, `avatar`, `bio`) or `ext:<namespace>`; `accent` stays as an alias of `ext:presentation`. so the same audience rule gates every field.
3. **drift:** a reader that does not know the namespace, or knows only a lower `v`, preserves it and shows nothing for it. it never fails and never rewrites it into an older shape.
4. **promotion, not elevation:** a namespace that many apps use gets a haruspex-published spec file (like `presentation`), **never a core field**. so core stays small and every addition is a new file plus one registry line.
5. **removal:** delete the file and the registry line; stored data is preserved as unknown.

the first entry is `presentation` v1 `{ accent: <canonical integer rgb> }`. skein's own extras stay in `ext["skein"]`.

## composition rules (these end the splicing)

1. **a module owns its directories in both languages, its fixtures and its public-API section.** one agent run owns a whole module: rust first, then the ts twin from the shared fixtures, then docs. no more per-language cards that touch the same files.
2. **splice budget.** a run may touch files outside its module in at most **3 places, each one line** (a registration or an import). more than that means stop and report: the orchestrator adds a seam or registry first. deleting a module's old code is not counted. an adoption run touches one **seam file** per app.
3. **add by registering.** message kinds, `ext` namespaces, inbox kinds, policy fields and record kinds are each a table plus one file per entry. no new `match` arm or `switch` case spread across files. proof for each registry: a test entry added by one new file and one registry line.
4. **the public api is frozen per module** (the public-surface lists from Y1r and Y1t2, plus the section in [social-api.md](../lib/haruspex/docs/social-api.md)). a run changes it only by an **api change request** in its report; the orchestrator decides.
5. **say a shape once.** a record states each concept once: a person is one `PartyRef { key, card? }` with `card { display_name, avatar, bio, ext }`, never repeated `from_`, `to_`, `resolver_` copies of each profile field. a policy field is one row of data (key, type, default, min, max, owner), not a struct plus a validator plus a twin in ts. fixtures drive the tests: one table runner per module reads the shared fixtures; delete a hand-written per-language test when a fixture covers the same case.
6. **spikes have kill criteria** (policy as data, schemas from one spec: see the modules). if the number is not met, drop the spike and keep the old code; do not half-adopt.

## the modules (not by language; each is a run for one agent)

**what carries over from the old cards is listed as "absorbs".** a module is done when its checklist is checked, its fixtures pass in both languages and its public-surface snapshot is unchanged except for entries named in the checklist.

### F. format: record, versions, wire, extensions, compat (finish first)
owns: `rust/src/{record,protocol}`, `ts/src/{record,protocol}`, `rust/fixtures/{record,protocol,compat}`, `lib/haruspex/docs/compatibility.md`. absorbs: V5, V7, V8, V9, C1 leftovers.
- [ ] **message-kind registry:** one file per kind family; `codec` and `service` dispatch through a table (a message kind such as `KnockRequest` is named in 7 rust files today). proof: a test kind added by one new file and one table line in each language.
- [ ] **`ext` registry** as above, with `presentation` v1 and the legacy accent shim in **one file** (finishes V8: profile ext end to end).
- [ ] **bounds are app-configurable everywhere** (finishes V9r and V9t; no hard-coded 64 KiB in the profile paths).
- [ ] **spike, schemas from one spec:** build the ts zod schemas for the social records from one field spec per record instead of hand-writing each (`zod_gen` cannot express `flatten`). **kill criterion:** `ts/src/social/model.ts` (484 lines) shrinks by more than half and the shared fixtures still pass; otherwise drop it.
- [ ] **compat:** the release snapshot script, one corpus per release, the previous release replayed, the mixed-version matrix with skein e2e (V5r, V5t, V5m).
- [ ] V7: finish the `non_exhaustive` audit and the downstream callers (V7r, V7s).

### P. policy (parallel with F)
owns: `rust/src/social/{policy,profile,accept,rate,deadline}.rs` and the ts twins, `fixtures/social/policy`. absorbs: B2, C2 (the record type), the accent alias.
- [ ] **spike, policy as data:** `policy.rs` is 2,450 lines and `policy.ts` 1,473. describe each field once (key, type, default, min, max, owner) and validate and project app bounds generically; the ordered accept rules stay hand-written. **kill criterion:** the two files together shrink by at least half and the policy fixtures are unchanged; otherwise keep them and only fix parity.
- [ ] rust and ts parity on the same fixtures, including relay rules and wire representation (B2r, B2t).
- [ ] disclosure fields are names or `ext:<namespace>`; `accent` is an alias.
- [ ] the policy is one record that the engine persists (C2; the engine owns the store).

### E. engine: requests, relay, contacts, groups, store (starts beside F and P)
owns: `rust/src/{social,friend}` (except policy files), `ts/src/social` (except policy files), `fixtures/social`. absorbs: C0, B1, B3, B4, B5, B6, FX1, V4f, V4f2, V4f3, V4ft.
- [ ] **`PartyRef` / `card`** replace the flat profile fields in every record, contract and wire conversion; no accent in records.
- [ ] reconcile the rust and ts contracts (C0, B1), then **friend-request transitions** with the decided fixes D-A7-1 to D-A7-8 as `intent: fix` fixtures (B3).
- [ ] **relay plan and digest merge**, including opaque `RelayItem` pass-through (B4); modern fixtures from the golden masters (FX1) and the name-parity runner (B6).
- [ ] **`SocialService` with sqlite and IndexedDB adapters and one migration**, both passing the conformance suite (B5); the friend record on `PeerKey` with its legacy backfill (V4f*).
- done when: a friend request between two engine instances that are never online together reaches its target through a relay holder and the outcome returns, under the default policy, in both languages.

### A. access: knocks, grants, group invites (after E's records and service)
owns: `rust/src/knock`, `ts/src/knock`, `fixtures/knock`. absorbs: K1 (K1a held-decision visibility, K1t acknowledgement, ignore and notification), K2, K3, I6.
- [ ] knock lifecycle on the engine with the decided rules D-K1 to D-K4; relay through the engine (K2); the role-grant effect with app authorization (K3).
- [ ] a role of admin or above calls the identity module's strong-assertion hook (a port; the identity module implements it).
- [ ] `group-invite` items and the `GrantPreview` port (I6).

### I. inbox and panel (after E; parallel with A)
owns: new `rust/src/inbox`, `ts/src/inbox`, `ts/src/panel` (view-models and solid wrappers). absorbs: I1, I2, P1, P2, P5 (late).
- [ ] the inbox with the kind registry (`friend-request`, `knock`, `share`, `group-invite`, `device-link` later, namespaced app kinds), the `AppEntry` registry, the `ActionHandler` port and `sendShare` (groups expanded at the sender).
- [ ] panel view-models and solid wrappers; an unknown kind renders a generic card from `summary`.

### ID. identity (core now, the rest later)
owns: `rust/src/identity`, `ts/src/identity`, `fixtures/identity`, `lib/haruspex/docs/identity-foundation.md`. absorbs: Z9a, ID1 to ID5.
- [ ] **core (now):** close Z9a's open authority and chain-admission contract; identity document and rotation chain (valid, stale, fork, revoked) in both languages; webauthn assertion verification from the real captured vectors (ID2v is done); rotation, add and revoke operations with the strong-ops policy and its bootstrap rule; the rust store with the genesis adoption of existing device rows, **rehearsed on a copy of real data** (`~/Desktop/freqhole-db-snapshot/`).
- [ ] **later:** encrypted bundle and key slots (ID3), device linking (ID4 link), own-device replication (Z8), the bundle design (Z6).

### adoption (apps; each run touches one seam file per app and deletes old code)
- **S1, skein friend requests and relay** (after E): loam D1a, D1b, D7; tumulus D2a, D2b, D3, D6. the hub relays friend requests.
- **S2, skein knocks** (after A): K4l and K4s; the canvas acl stays in the canvas doc.
- **S3, retire the social backends** (after S1, S2): D4, D5; one-time versioned importers, old data kept one release (Q17).
- **S4, skein binds the panel** (after I): P3a to P3e.
- **T1, charnel and spume** (after I and E): mount the panel; the share modal on `sendShare` (I3, I3b); deep links (I5).

## order and effort

| round | runs in parallel | why |
| --- | --- | --- |
| 1 | **F, P (spike first), ID core, E** | different directories; E and P build against the current public api, which is frozen |
| 2 | **A, I**; then S1 | need E's records and service |
| 3 | **S2, S4, T1**; then S3 | need A and I |

about **18 module runs** (F 2, P 1 to 2, E 3, A 2, I 2, ID core 2, adoption 6), in roughly 6 to 8 rounds of 3 or 4 at a time. this is a guess with a 50% margin; the first round will measure it. a module run is bigger than the old cards (several old cards each), which is the point.

**deferred, not on the finish line:** encrypted bundle, key slots and linking (ID3, link), own-device replication (Z8, Z6), hub compositions, signed access attestations, the friends' apps view (P5), mobile deep links, ts-engine polish beyond what spume and charnel need.

## decisions taken (veto by saying so)

| id | decision |
| --- | --- |
| T1 | the taxonomy rule above decides where any field goes; a field that two apps must read identically to interoperate is core, everything else is policy or `ext` |
| T2 | accent is `ext` (`presentation` v1); the legacy profile accent field is frozen behind one shim file; no new record, wire kind or policy field carries it |
| T3 | `ext` gets a registry of namespace specs; promotion means a published spec file, never a core field |
| T4 | the splice budget (3 one-line edits outside the module) and add-by-registering are rules for every run |
| T5 | work is assigned per module (both languages, one run); the old per-card graph is history |
| T6 | policy-as-data and schemas-from-one-spec are spikes with the kill criteria above |
| T7 | one `PartyRef` replaces the repeated profile fields in records |
| T8 | each module's public api is frozen; changes go through an api change request in the run report |

## how a module run works

the orchestrator pastes [the worker brief](./haruspex-worker-brief.md) and the module's section above into the agent's prompt. a module owner **may read** `lib/haruspex/docs/*` (social-api.md, compatibility.md, identity-foundation.md, modularity.md) and its own module directories; it does not read the long plan, the graph or the old cards. it works rust first, then ts from the shared fixtures, runs both test suites and the architecture checks, and reports in the usual format plus: files touched outside the module (with the reason), api change requests, and any kill-criterion measurement. the owner runs all git commands; the orchestrator lists each run's changed files so the owner can commit per run.
