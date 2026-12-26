# relay audit

## result and measurement boundary

The shared scenario suites pass for peer and backup flows in both languages. The audit found the operation paths and fixture-level counts below, but the test worlds do not expose a common per-kind counter for puts, pull sessions, stored bytes, or peak held bytes. Counts marked **path-derived** follow the fixture steps and implementation; they are not emitted by a counter. Payload byte totals and serialized wire-byte totals are therefore **not measured**. The sealed-chat TypeScript scenarios were skipped because the `sealWasm` injection was disabled.

The shared scenario harnesses load the same JSON files under [rust/fixtures/scenarios](../lib/haruspex/rust/fixtures/scenarios). TypeScript's sealed chat uses [scenarios.test.ts](../lib/haruspex/ts/src/peer/core/scenarios.test.ts); Rust's uses [chat_sealed.rs](../lib/haruspex/rust/tests/chat_sealed.rs). Rust's sealed scenario run passed seven scenarios and failed `sealed-receive-checks` at step 11; this is unrelated to relay accounting.

## scenario counts

| flow | TypeScript | Rust | held bytes |
|---|---|---|---|
| 1:1 chat, both online (`chat/sealed/message-delivered.json`) | 0 puts, 0 stored items, 0 relay payload bytes; direct first | same; direct first | 0 stored relay bytes |
| 1:1 chat, offline then online (`chat/sealed/sealed-offline-message.json`) | 2 MLS items leave the sender while the target is offline; path-derived as 2 puts and peak 2 held, then 2 pushed items taken | same 2 item/hold counts; receiver refresh advertises `relay-pull`, then takes both | unmeasured; the fixture's `wire.items` is an aggregate item count, not a byte count |
| friend request and outcome (`offline-request-via-relay.json`) | path-derived: 2 puts through `rollo` (one request, one acceptance outcome), each held then taken; normal reachable flow uses relay-side push, not an explicit pull | same 2 puts and held items; recipient refresh uses the `relay-pull` feature to take them | unmeasured |
| group-sized fan-out | no 5- or 20-member scenario; `group-create-invite-accept.json` has two invite targets, both directly reachable, so 0 relay puts | same fixture and result | 0 relay payload bytes for the two direct invites; requested 5/20 sizes unavailable |
| presence and sync | 0 relay puts or held payloads in the presence/sync scenarios; those records use direct peer/device exchange | same | 0 relay payload bytes |
| backup (all three shared backup scenarios) | path-derived: 4 successful puts total, 2 locator `relay-get` attempts, and 1 slot retract across the fixtures; at most 1 current slot per fixture | same | bundle sizes are not exposed; payload byte totals unmeasured |

For the offline chat fixture, the sealed-world assertion reports two MLS items before the target returns and four cumulatively after delivery. The receiver-side increment is two copies delivered from `rollo`; both are acknowledged as taken. This establishes item counts, not byte counts. For backups, `backup-floor-interval.json` advances the sequence from 1 to 2 (a replacement in the same slot), `backup-opt-out.json` retracts its slot and then attempts an empty lookup, and `backup-restore-with-code.json` restores from the stored item without consuming it. The malformed recovery code is rejected locally, before a relay query.

## relay selection, delivery, and retention

- New friend statements first try every active target device directly. Only if none accepts the direct send does the sender immediately try relay candidates. Sealed chat also attempts the target directly first and falls back when the target device does not answer with `relay-taken`. There is no hedged direct-plus-relay send. A handoff can try up to three relays sequentially.
- For a normally reachable recipient, TypeScript opens relay sessions and relies on the relay to push held items on arrival; its explicit pull loop is used when local reachability is `nobody`. Rust's refresh advertises `relay-pull`, and a relay streams held items on that session. Both refresh at startup; TypeScript's watch runs each minute but refreshes after a gap over ten minutes, while Rust's relay watch refreshes each minute.
- A relay removes a queued item after the recipient processes it and returns its id in `relay-taken`. A successful new direct send does not create a relay copy. There is no cross-path retract when a copy was already stored by an earlier failed direct send; it remains until a relay push/pull is taken or its TTL expires. The scenarios do not exercise this race.
- Backup is intentionally different: it always puts the encrypted bundle into a write-key slot. Restore uses `relay-get` and leaves the slot intact; replacement, explicit opt-out/retract, or expiry ends retention.
- Each relay accounts for payload bytes it stores, independently. Replication to multiple relays multiplies storage consumption; a duplicate id at one relay does not create another stored copy. Current shared scenarios report neither payload sizes nor serialized transfer bytes, so actual relay traffic and quota consumption cannot be totaled.

## quota and ttl defaults

| item kind | payload cap | default ttl / maximum ttl | kind quota |
|---|---:|---|---|
| friend request and outcome | 16 KiB | signed request/outcome deadline, capped at 60 days | 20 items per target; 50 per handing peer |
| sealed MLS | 64 KiB | 30 days / 60 days | 500 items and 8 MiB per target; 1,000 per peer; 64 MiB pool declared but not enforced |
| app item | 64 KiB | 14 days / 60 days | 100 items and 4 MiB per target |
| backup | 1 MiB | 90 days / 365 days | one item per locator/slot; 256 MiB pool declared but not enforced |

The generic relay-store defaults are 1,000 held items, 50 per peer, 20 per target, and 60 days maximum ttl; the kind row supplies tighter item limits and payload rules. The default friend-hub class allows 250 MB per identity for 90 days; `member` allows 250 MB for 365 days, `visitor` 25 MB for 30 days, and `admin` has no byte cap for 365 days. An unknown class is refused. These are policy ceilings, not measured usage in the scenario worlds. `poolBytes`/`pool_bytes` appear only in the kind registry and parity fixture; no relay admission path enforces the declared MLS or backup pool cap.

## defects and owner policy questions

### defects

1. The shared harnesses cannot produce the requested comparable measurements: TypeScript trace events carry item ids but not byte lengths, Rust's general scenario view has no relay counters, and the sealed Rust `wire.items` count merges relay puts and deliveries. The scenarios cannot currently prove per-kind puts/pulls/bytes.
2. No shared group fan-out fixture represents 5 or 20 members. The group invite scenario only has two recipients, so the requested fan-out comparison has no measurement.
3. There is no sender-driven cleanup of an already-held copy when the same item is later delivered directly by another path. The current relay acknowledgement cleans it only after that relay sends it and receives `taken`; otherwise it can occupy quota until a later pull/push or ttl expiry. This ordering is not covered by a shared scenario.
4. The declared 64 MiB MLS and 256 MiB backup `poolBytes` caps are not enforced. The field is present in the registry and parity fixture, but neither TypeScript nor Rust relay admission reads it.
5. The sealed Rust shared-scenario command has one failing non-relay assertion: `sealed-receive-checks`, step 11, expected id-only page entries but got populated message entries.

### policy questions

1. Should Rust and TypeScript use the same receive policy (Rust's pull-on-refresh versus TypeScript's normal-reachability push-on-arrival), or is this intentional?
2. Should an acknowledged direct delivery trigger best-effort retraction of a prior relay copy, or is eventual delivery/deduplication until ttl sufficient?
3. For the 5/20-member exercise, should fan-out mean one per-member group invitation, or another existing group operation? The current shared group API does not include sealed group chat.
4. Should quota usage expose stored payload bytes only, or include encoded frames, handshakes, and replicated transfer bytes? How should multi-relay copies be displayed?
5. Should a successful backup restore leave the slot available for another device (current behavior), or should restore consume it?
