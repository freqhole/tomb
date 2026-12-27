# WORLD-2a progress

updated: 2026-12-26

| card | status | last update |
|---|---|---|
| WORLD-2a | done: sections 4-8 documented | 2026-12-26 |
| WORLD-2b onward | pending: ordered cards are in the scenario doc | 2026-12-26 |

## assumptions

- all six WORLD-SPIKE recommendations are accepted, as confirmed in `docs/haruspex-wave-e.md`.
- the existing world fixture remains canonical; persona data extends `world.json` rather than creating a competing
  data file, and WORLD-2b adds its generator.
- bot engines are testing adapters over `Peer`, with the injected clock and existing command/UI registries.
- the default necropolis cast is the full roster; a named subset is available for constrained runs.

## decisions needed

- one: choose what `presence: flap` controls. the QUESTION block in section 4 recommends a testing-only
  endpoint lifecycle command; this blocks only presence-flap implementation, not the data, friend, chat or app-use
  cards.

## hard problems

- the documented bot chat path must remain the real sealed `peer.chat` path; no plaintext or random-response
  fallback is allowed.
- the current `Peer` facade cannot take its own endpoint offline; do not implement presence flapping through a
  transport hook before the owner resolves the documented question.
- no existing `examples/necropolis/.gitignore` or `.data/cast/` path was present during inspection; WORLD-2f
  creates the ignore rule and guards the narrowly scoped reset target.

## reuse audit

- canonical world and generated TypeScript mirror: section 2b and
  `ts/src/peer/bootstrap/world/seed.test.ts`; the current generated mirror is
  `ts/src/peer/bootstrap/world/cast.generated.ts`.
- existing stepper, manual clock, fake-peer world and command registry: `ts/src/testing/peer/scenario.ts`,
  `ts/src/testing/peer/world.ts`, and section 3d.
- existing Storybook player and viewer: `ts/stories/scenarios/network/replay-stage.tsx` plus
  `NetworkPlayer`; keep them rather than creating another player.
- existing panel UI control helper: `ts/stories/scenarios/panel/scenario-controls.ts`.
- existing cast scripts to retire: `ts/stories/_stage/welcome-world.ts`,
  `ts/stories/scenarios/friends/friend-request-cast.tsx`,
  `ts/stories/scenarios/welcome/{welcome-panel.tsx,welcome.stories.tsx}`,
  `ts/stories/components/chat/live-chat.ts` and its consumers in
  `ts/stories/scenarios/chat/{conversation-scenario,conversations-scenario,group-conversation-scenario}.tsx` and
  `ts/stories/components/chat/thread.stories.tsx`; the welcome-world lifecycle also has a consumer in
  `ts/stories/scenarios/devices/security-and-devices.stories.tsx`.
- existing necropolis CLI and make targets: `examples/necropolis/cli/src/main.rs` and
  `examples/Makefile`; extend one-process hosting instead of adding another host binary.

## files touched by card

- WORLD-2a: `docs/haruspex-world-scenarios.md`, `docs/progress/WORLD-2a.md`.
- WORLD-2b onward: proposed file lists are recorded in section 7 of `docs/haruspex-world-scenarios.md`; no
  implementation files changed by WORLD-2a.

## verification

- documentation-only task; reviewed the requested worker brief, WORLD-SPIKE sections 1-3, wave E owner notes,
  the Storybook scripted cast/chat flows, current scenario player, testing exports and necropolis CLI/makefile.
- no code or test suite changed.
