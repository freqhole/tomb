# GROUP-LOG-SPEC progress

started 2026-12-26 14:40. one orchestrator, document only (plus `lib/haruspex/ts/tools/seal-model/` for checking the rules).

## cards

| card | status | last update |
| --- | --- | --- |
| G1 read the brief, sealed plan, decisions, hard problems, wave-e | done | 14:45 |
| G2 read groups v1, device authority rule, seal manager, group wire | done | 15:00 |
| G3 design: authority, ordering, concurrency, removal, churn, late admin, MLS binding | done | 15:20 |
| G4 model-check the rules (`ts/tools/seal-model`) | done | log rules and group thread scenarios pass |
| G5 write `docs/haruspex-group-log-spec.md` with cards and oracles | done | |
| G6 planner addendum: relay audit, fan-out budget | done | spec section 5 |

## assumptions

- nothing in groups v1 is released: its records and notices are deleted, not converted.
- two devices per member for the traffic budget.
- the recommended option of each question in spec section 8.

## decisions needed

- three product questions (spec section 8).
- planner: `groupRelayCopies` default 1 for group items (spec section 5).

## hard problems logged

- none. found for other cards: items from a sender not allowed now must not count toward `behind` (applies to ORDER-1, pairs too); any member's commit can evict any leaf today (spec 4.2 rule 4); the 64 KiB `haruspex:mls` cap refuses pq welcomes above about 22 leaves.

## files touched

- created `docs/progress/GROUP-LOG-SPEC.md`
- created `docs/haruspex-group-log-spec.md`
- created `lib/haruspex/ts/tools/seal-model/{group.ts,group-check.ts}`
- edited `lib/haruspex/ts/tools/seal-model/{model.ts,check.ts}` (group rules, scenarios, ranking over all other identities)

eslint and a strict tsc pass on the tool folder. ran `cargo test ... the_welcome_grows_with_the_group` once for sizes; no product files changed.
