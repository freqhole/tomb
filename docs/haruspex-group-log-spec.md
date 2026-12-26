# group log and group chat (GROUP-LOG-SPEC)

status: written 2026-12-26. documents and checkers only: no product code. the rules in sections 2 and 4 were checked in `lib/haruspex/ts/tools/seal-model/` (section 6). product choices still open are in section 8; the text below assumes the recommended option of each.

legend: **[v]** read or run in this checkout, **[r]** recalled or estimated, to be checked by the card that relies on it.

## 0. the shape in one paragraph

a group is a set of signed operations, like a device log. its roles and members are a pure function of that set, so two peers holding the same operations agree, whatever order they arrived in. there is no sequencer and no required owner. authority is a rank: nothing signed by someone can change anyone who ranks above them, which is what makes a removal final without a server. the MLS thread is only a projection of the result (members of the log times their devices); the committer rules of the sealed contracts (6.6) keep doing the convergence.

## 1. records

### 1.1 identity of a group

group id = `hex(blake3(canonical bytes of its create operation))`. it cannot be chosen, reused or claimed by a second creator.

### 1.2 operation

same envelope as a device operation (`devices/statement.rs` **[v]**): `{ id, statement, signature, accepted? }`, `id = blake3(canonical statement bytes)`, canonical json with a domain.

```
statement = { domain: "haruspex/group-op/v1", group?, kind, by, device, on?, role?, card?, settings?, invite?,
              deps: sorted ids, at, rules? }
kind      = "create" | "add" | "role" | "remove" | "leave" | "card" | "settings"
```

| kind | signer (`by`) needs | fields |
|---|---|---|
| `create` | anyone; becomes the founder | `card`, `settings`, 16 random bytes in `invite`; no `group`, empty `deps` |
| `add` | admin or owner; `on` is not a member | `on`, `invite`; `accepted` = the invitee's acceptance |
| `role` | owner; `on` is another member ranked below, or yourself stepping down | `on`, `role` |
| `remove` | admin or owner, ranked above `on`; an admin or owner target needs an owner | `on` |
| `leave` | a member; not the only owner | (none) |
| `card` | admin or owner | `card` (the existing `GroupCard` without `created_at` **[v]**) |
| `settings` | owner | `settings: { chat }` |

`at` is informational and never decides anything. `device` is the signing key; `by` is its identity.

### 1.3 acceptance (consent)

the invitee signs, with the accepting device:

```
{ domain: "haruspex/group-accept/v1", group, invite, identity, device, name?, relays?, expires_at? }
```

an `add` is valid only with a matching acceptance, and only if no `add` in its past used the same `invite`. so nobody can be put into a group without consenting, and an old acceptance cannot bring back someone who left. `expires_at` is checked by the adding device against its clock. `name` and `relays` are section 8, question 3.

## 2. rules

### 2.1 roles and rank

roles: `member` < `admin` < `owner`. rank = `(role, depth)`, where depth is the length of the longest dependency chain under the operation that granted the role (the create operation is depth 0).

`a` outranks `b` when `a.role > b.role`, or the roles are equal and `a.depth < b.depth` (made earlier). equal role and depth: neither outranks. no operation ids or clocks are compared.

**may act on:** `actor` may remove or change `target` only if it outranks it, and, when the target is an admin or owner, the actor is an owner.

consequences: the founder is never removed or demoted by anyone else; an owner can only be changed by an owner made earlier; admins manage members only. a group does not need the founder: any owner does everything on everyone below.

### 2.2 the state: a pure function of the set

`resolve(ops) -> { members: { identity: { role, depth } }, card, settings, effective, heads }`

1. **valid in its own view.** an operation is valid if the table in 1.2 allows it in `resolve(its past)`. invalid ones are kept, never counted.
2. **what counts.** `leave` and stepping down always count (lowering yourself needs no authority). every other valid operation is decided **highest rank first**: repeatedly take the undecided operation whose signer has the highest rank among the operations already counted in its past. a rank is final when it is the highest left, because only higher ranks can change it. an operation counts unless:
   - among the counted operations in its past, its signer no longer has the role it needs, or (for `remove` and `role`) may no longer act on the target;
   - a counted operation **concurrent** with it removes or demotes its signer: **nothing you sign without having seen your own removal or demotion counts**;
   - for `remove` and `role`: a counted concurrent operation raised the target to where the signer may not act on it.
3. **a person's role** is the highest grant about them (`create`, `add`, a raising `role`), after capping each grant by every counted removal (caps at none) and demotion (caps at its new role) that the grant did not come after. a role obtained before, or without sight of, a removal or demotion never comes back. its depth is the shallowest among the grants that give that role.
4. `card` and `settings`: the counted operation with the greatest depth, then the smallest id.

### 2.3 devices and a removed or stolen device

an operation is used only if its `device` is an active device of `by` now (by the device log), **or** an operation signed by an active device has it in its past. so a stolen device's operations made after it was removed are ignored (nobody builds on them: a client lists as `deps` only the heads of operations that count), and ordinary history signed by a since-retired phone stays.

### 2.4 one agreed order

the state does not depend on any order. where one is needed (history view, "what happened"), it is the counted operations sorted by `(depth, id)`. every replica with the same set prints the same list; a late operation can appear in the middle of it, marked with when it arrived.

### 2.5 concurrent changes

| two admins at once | result |
|---|---|
| add the same person | member once |
| one adds, one removes | removed (add again afterwards) |
| owner A removes admin B while B removes member C | B removed; C stays |
| earlier owner A and later owner B remove each other | B removed; A stays |
| owners of equal depth act on each other | neither can; a more senior owner decides |
| admin removes a member who is concurrently made admin | the removal does not count |
| two role changes to one person | a demotion or removal wins; between two raises the higher |
| two card edits | deeper, then smaller id |
| the two remaining owners both leave | both count; the group has no owner, admins keep managing members, no one new can be made admin |

an operation that did not count is shown to its author as "did not take effect", with the operation that beat it.

### 2.6 removal and re-add, leaving, deleting

- removal takes effect in a replica as soon as it has the operation: the person leaves the allowed set at once.
- re-add: a new invite, a new acceptance, a new `add` that has the removal in its past. new leaves; nothing sent in between is readable.
- `leave` also voids what the leaver signed elsewhere without having seen it.
- the only owner makes another owner before leaving.
- **delete group** = remove everyone the owner may act on, then leave. refused when a more senior owner remains.

### 2.7 a late or offline admin

their operations join the set whenever they arrive and are judged as concurrent with whatever they had not seen: void if they were removed or demoted meanwhile; beaten by a concurrent removal of the same person; otherwise they count, even weeks later. on the MLS side they first pull what is held for them; past the relay ttl (30 days **[v]**) or past `retention_epochs` they are re-added by R5.

### 2.8 limits and versions

- at most 1,024 operations per group (the device-history ceiling **[v]**), and per-signer quotas as `devices/admission.rs` **[v]** does; a store keeps operations only when valid in their own view, so a member who is not an admin can add nothing but their `leave`.
- `rules` as in the device log: an operation with newer rules, signed by someone who is an admin or owner here, makes the group read-only on this replica with a typed `group_rules_too_new`.
- cost: resolve must handle 1,000 operations under 500 ms after signatures are verified (the device-replay budget **[v]**); cache each past's view.

## 3. replication

- **who holds the log:** every member (section 8, question 2). the invitee gets it after the `add`, not before.
- **wire:** a new `haruspex:group-ops` message, `{ group, have: heads, ops, device_ops, want? }`, at most 64 operations per frame. `device_ops` carries the device histories of the signers and members, proven as friend statements carry `authority` today, because co-members may not be friends.
- **inside the thread:** when the group has a chat thread, new operations, device operations and ticket bundles also go as sealed content (`haruspex:group-ops`, `haruspex:group-tickets`). that is how offline members get them: relays see neither roster nor names. a member's existing device posts its new device's operations and tickets there.
- **who may talk:** a non-friend co-member is admitted for exactly these: group messages, sealed items of a shared group, tickets. no presence, profile or friend chat.
- a relay never receives a plaintext group operation (relays already refuse group kinds **[v]**).

## 4. the log and the MLS thread

one thread model. a thread has an **audience**: a pair (today) or a group id. everything in contracts 6.x holds, with these additions.

### 4.1 binding

- allowed set = members in `resolve(log)` times each one's active devices.
- the group id is a custom extension in the MLS **group context** (set at creation, immutable).
- every commit of a group thread carries the committer's **log heads** (all frontier operation ids it holds) as MLS authenticated data (`set_aad` **[v]**; unencrypted, so relays see opaque hashes).
- the welcome's **group info extensions** (`create_group_info_with_extensions`, readable before joining through `unverified_group_info` **[v]**) carry the heads, and the operations and device histories when they fit in 64 KiB; otherwise the joiner asks for them and the welcome waits.

### 4.2 what a receiver accepts

a commit is applied only when, else it **waits** (6.4):

1. every operation its heads name is held (ask for the missing ones);
2. its heads causally include the heads of the commit it builds on (so nobody can justify an eviction from an old view);
3. every leaf it adds is allowed now;
4. every leaf it removes, and does not add back in the same commit, is justified: its device is not active now, or its identity is not a member in `resolve(past(heads))`. for a pair thread: the device is not active now.
5. its sender is allowed now, **or** an item from an allowed sender is built on or sealed in its state (**vouched**: somebody legitimate applied it before the sender was removed).

rule 4 is new for both kinds of thread: today any member's commit can evict any leaf **[v: `device.rs` `open` checks only added leaves]**.

### 4.3 what a sender does

- **never seal in a tree that holds a leaf you do not allow.** commit the removal first, without waiting for your rank delay; the message stays pending until that commit is merged. this, not commit convergence, is what keeps a removed member out.
- **R1 ranking** for a change: the device that signed the log operation, then the changed identity's own devices, then other eligible devices by `(role, depth, device key)`. delay `takeover_ms * min(rank, 8)`. one commit carries every membership change that is due (batch).
- a send to a group with no thread: the device whose operation turned chat on creates it at once, others after their rank delay. two threads for one group: the smaller id wins (R7), messages are sealed again (R8).
- **items from a sender not allowed now never count toward `behind`, resync or asking to join.** without this a removed device that keeps committing makes everyone forget the thread (6.6). this applies to pair threads too and should land with ORDER-1.
- **R2 for groups:** the self-update interval is `update_every_ms * max(1, ceil(leaves / 8))` (policy). see section 5; the cost is a longer window of post-compromise exposure in large groups.
- **leaf cap** (`max_sealed_leaves`, 64 **[v]**): leaves are taken in `(role, depth, identity, device key)` order; inviting past the cap is refused with `group_full` when chat is on.
- new members read nothing sent before they joined. say so in the ui.
- chat: the facade thread id of a group is the group id; messages are accepted from any member, friend or not; blocking a co-member hides them here only.

## 5. relay and fan-out budget (planner addendum, `docs/haruspex-relay-audit.md`)

assumed: 2 devices per member; every item goes to every other leaf; direct first, a relay only for a device that does not answer. 5 members = 10 leaves, 9 recipients; 20 members = 40 leaves, 39 recipients.

sizes: pq welcome **[v, run today]** 16 KB at 5 leaves, 31 KB at 10, 59 KB at 20 (about 2.9 KB a leaf, so about 117 KB at 40). a 100-character chat message about 0.5 KB **[r]**. a pq commit after creation about 10 to 15 KB at 10 leaves and 15 to 50 KB at 40, larger while the tree is new **[r: measure in CHAT-2a]**.

| per event | 5 members | 20 members |
|---|---|---|
| message, everyone online | 9 frames, 4.5 KB, **0 relay** | 39 frames, 20 KB, **0 relay** |
| message, everyone offline, 1 relay copy | 9 puts | 39 puts |
| message, everyone offline, 3 copies (today) | 27 puts, 14 KB | 117 puts, 60 KB |
| commit, direct | 90 to 135 KB | 0.6 to 2 MB |
| commit, everyone offline, 3 copies | up to 0.4 MB | up to 6 MB |
| add one member (2 devices) | one commit + 2 welcomes of about 37 KB | one commit + 2 welcomes of about 123 KB |
| weekly self-updates, 7 days each | 10 commits, 90 items, 1 to 1.4 MB | 40 commits, 1,560 items, 23 to 78 MB |
| weekly self-updates, scaled (4.3) | 5 commits, 45 items, 0.5 to 0.7 MB | 8 commits, 312 items, 5 to 16 MB |

**what the current limits do to this [v, `seal/kinds.ts`, `rust/src/relay/kinds.rs`, `reachability/budget.ts`]:**

1. `haruspex:mls` payload cap is 64 KiB. a pq welcome passes it above about 22 leaves, so relays refuse it and an offline device of a group of about 12 or more cannot be welcomed. **raise the kind cap to 256 KiB** (plan 2.9, option A).
2. 1,000 held items per handing peer per relay: when a group's recipients share a relay, 39 of them make that 25 unread messages, then `too_many_from_peer`.
3. 500 items and 8 MiB per target: a device away for more than 500 group messages misses the newest ones until it drains.
4. 20 inbound frames per sender device per minute: enough for chat, not for catch-up sent frame by frame (CHAT-FIX saw it). batch operations into one frame.
5. the carrier sends one device at a time and stops at the first refusal **[v: `chat/service.ts` `carry`]**: one unreachable device with no relay blocks the rest of a group.

**what the design should do about it:**

| reduction | effect | where |
|---|---|---|
| scale the self-update interval with leaves | the weekly load grows with L, not L squared; the biggest lever | CHAT-2a |
| one relay copy per target for group items (policy `groupRelayCopies`, default 1), 1:1 unchanged | 3x fewer puts and held items; less redundancy | CHAT-2b, planner confirms |
| one commit per batch of membership changes, one committer (R1) | no per-person commit storm | CHAT-2a |
| carry log changes once, in the thread; direct `group-ops` only between peers whose heads differ | log traffic stays small (about 0.5 KB an operation) | GROUP-LOG |
| concurrent fan-out, per-device failure | latency and no blocking | CHAT-2b |
| later: one put naming many targets (same bytes) | 1 upload instead of 39 when targets share a relay | a wire change: leave to RELAY-POLICY-SPEC |

nothing in the log itself needs to change to save traffic. commits are the cost, and their number is what to limit.

## 6. what was checked

both run with node 22.18 or newer, no dependencies, in `lib/haruspex/ts`.

**the log rules** (`node tools/seal-model/group-check.ts`): a founder and three people in four role mixes, every history of up to 3 further operations (1.87 million, every concurrency and every backdated operation among them), plus 300,000 random histories of 4 to 9. all pass: every decision holds against the final set (consistent); the founder changes only by their own hand; adding what a removed signer signs without having seen the removal changes nothing (final); nothing a target signs undoes a counted removal or demotion (sticks); no operation changes anyone who ranks above its signer (seniors).

the same checker rejects "any admin removes any admin" in both forms (`--variant=flat-both`, `flat-senior`): a removed admin signs an older-looking operation and undoes the removal. **this is why rank exists.** counterexamples found while drafting and now covered: a concurrent re-add demoted a member; a role granted concurrently with a removal or demotion came back after a later add; deciding in the order authors saw ranks let a void grant make someone look senior; an admin removed a member being made admin at the same time.

**the thread** (`node tools/seal-model/check.ts --rules=proposed --timely`): the 13 pair scenarios of STRONG-1 and 5 group scenarios (add, remove, swap, and add and remove with the admin offline; three or four identities, one device each) pass, 17 by complete search, with the new property "nothing is sealed where a removed device can read it". 20,000 random runs each with `--probe` pass. without hold-send, four scenarios including the pair `remove` leak. the `behind` rule of 4.3 was found by a complete search (`group-remove`).

**not covered:** the acceptance signature, device vouching (2.3), more than one log change per thread run, a malicious member (so rules 4.2.2 and 4.2.4 are reasoned, not modelled), groups beyond four identities, openmls itself (custom group-context and group-info extensions with leaf capabilities **[r]**), relay quotas.

## 7. cards

paths under `lib/haruspex/`. order: GROUPS-3, then GROUP-LOG; CHAT-2 after GROUP-LOG and ORDER-1 to ORDER-5. nothing in groups v1 is released, so v1 records, `group-notice` and owner-bound code are **deleted, not converted**.

### GROUPS-3: the log and its rules (two cards, rust then ts; high)

**GROUPS-3r** files: new `rust/src/social/group/{mod,ops,statement,resolve,store}.rs`, `rust/src/social/mod.rs`, `rust/fixtures/groups/log-v1.json`, new `ts/tools/seal-model/group-generate.ts` (writes the fixture from `group.ts`, as `tools/authority-model/generate.ts` does).
**GROUPS-3t** files: new `ts/src/social/group/log/{ops,statement,resolve,store}.ts`, one export line.

- move the dag walk and past bitsets of `devices/replay` to one shared helper; do not write a second one.
- operations are stored as opaque social records (`group_op`, keyed group and id), as groups v1 records are **[v]**: no migration.

oracles: every fixture case gives the model's members, roles and counted set under shuffled delivery and renamed ids; each row of 2.5 is a named case; an `add` without, with a wrong, or with a reused acceptance does not count; a stolen device's operation after removal is ignored and a retired device's earlier one is kept; 1,000 operations under 500 ms.

### GROUP-LOG: members share the log (rust then ts; high)

files: `rust/src/protocol/kinds/groups/{mod,reply,notice}.rs` (delete notice, add `ops.rs`), `rust/src/peer/core/groups/{mod,store,direct}.rs`, generated schema, `ts/src/peer/core/groups/{service,wire,view,direct}.ts`, `ts/src/peer/groups.ts`, delete `ts/src/social/group/records.ts`, `rust/fixtures/scenarios/groups/`, `lib/haruspex/docs/{social-api,compatibility}.md`.

- feature `groups: 3`; invite carries the group id and card; the reply carries the acceptance, ticket bundles and device operations.
- `haruspex:group-ops` (section 3); admit non-friend co-members for group kinds only.
- facade: `create`, `invite`, `respondToInvite`, `removeMember`, `setRole`, `leave`, `delete`, `rename`, `setAvatar`; snapshot gives each group's `role` and members with roles; any member serves the picture.
- membership feeds `GroupMembershipProvider` from the resolved log.

oracles, shared scenarios: two admins concurrently remove and add, both sides converge; a removed admin's later invite has no effect; an admin offline through both returns and converges; leave, then a new invite; a non-friend member is listed with the accepted name and can fetch the log; a stranger gets nothing; an owner cannot remove the founder.

### CHAT-2: group threads (three cards)

**CHAT-2a, the manager (high; rust).** files: `rust/src/seal/device.rs`, `rust/src/seal/manager/{types,book,members,items,send,settle,tick,mod}.rs`, `rust/src/relay/kinds.rs`, `ts/src/seal/kinds.ts`, kind fixtures, `rust/src/seal/tests/manager/`.
`Audience::Group`, `on_group(group, members, heads)`; 4.1 to 4.3; kind cap 256 KiB.
oracles: scenarios for add, remove, swap, admin offline; a removed device opens nothing sealed after the removal; a member's commit evicting an allowed member is not applied; a commit with heads older than its parent's waits; a removed device that keeps committing makes nobody behind; a welcome for 40 leaves is accepted by a relay; print self-update, remove and add commit sizes at 10 and 40 leaves.

**CHAT-2b, peer cores and chat (high; rust and ts).** files: `rust/src/peer/core/chat/{mod,send,records,seal}.rs`, `rust/src/peer/core/sealed/{mod,carrier}.rs`, `ts/src/peer/core/chat/{service,records,view,seal}.ts`, `ts/src/peer/core/sealed/{service,carrier}.ts`, `ts/src/peer/chat.ts`, `ts/src/seal/wasm/index.ts`.
group open, send, receive; log, device operations and tickets as thread content; concurrent fan-out; `groupRelayCopies`.
oracles: three members, one offline, one not a friend of another: all converge and read; one unreachable device does not delay the others; relay puts per message equal the table of section 5.

**CHAT-2c, ui (high; the owner iterates).** `ts/src/solid/ui/groups/{group-panel,group-access,group-invitations}.tsx`, `ts/src/solid/ui/chat/`. roles and who may do what (hide what is not allowed), "did not take effect", the notice that members see the roster and each other's names, "not a friend" label, no earlier history, `group_full`.
oracles: stories for member, admin and owner; a member never sees an admin action.

hooks: `peer.groups.*`, `peer.snapshot().groups`, `peer.groups.subscribe` (operations that counted or were beaten), `peer.chat.*` unchanged.

## 8. product questions

```
QUESTION (GROUP-LOG-SPEC):
groups have no server, so "who can remove whom" must be a strict ladder or a removed admin can undo their own removal.
1. ranks:
   1) the creator cannot be removed or demoted by anyone else; an owner can be changed only by an owner made before them; only owners change admins; admins manage members. (recommended)
   2) as 1, but owners can never change each other (a compromised second owner can only be escaped with a new group).
2. roster: the plan had "members or admins only" per group.
   1) v1: every member sees the member list; drop "admins only" (a signed log cannot be half shown, and chat needs the list anyway). (recommended)
   2) also build admins-only groups, without chat, where members take the admins' word.
3. co-members who are not your friends:
   1) they see the name you choose when accepting, labelled "not a friend"; their devices may reach yours for this group's items only; your acceptance may list your relays so they can reach you offline. (recommended)
   2) keys only, no names; delivery only through friends or a shared hub (offline delivery between non-friends often fails).
recommendation: 1, 1, 1.
```
