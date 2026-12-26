# NOTIFY-EX-LITE

| card | status | last update |
| --- | --- | --- |
| NOTIFY-EX-LITE | partial; chat blocked | 2026-12-26 15:22 -05:00; prompt wording refreshed |

## assumptions

- the existing peer notification policy controls preview privacy.
- the example Makefile, peer core, and bridge belong to other cards.

## reuse

- `peer.notifications.subscribe`, `PeerBridge::subscribe_events`, `defaultUiTranslator`,
  `navigate`, and the existing notification policy and catalog messages.

## decisions needed

- none yet.

## hard problems

- chat messages are not emitted as inbox `Notification` values in either peer; the
  notification contract has no chat kind. the tauri shell also does not forward
  chat events. implementing policy-aware chat notifications needs peer-core and
  bridge work owned by another card.
- the default inbox preview policy is not hidden; no chat notification or chat
  preview was invented in the hosts.
- notification clicks set the controlled route; the shared workspace owns its
  narrow-layout panel visibility, so opening the panel there is not verified.

## files touched

- `docs/progress/NOTIFY-EX-LITE.md`
- `lib/haruspex/rust/i18n/en-US/haruspex.ftl`
- `lib/haruspex/ts/src/i18n/generated.ts`
- `lib/haruspex/ts/src/peer/notification-sink.ts`
- `lib/haruspex/ts/src/peer/notification-sink.test.ts`
- `lib/haruspex/examples/hello-pwa/src/main.tsx`
- `lib/haruspex/examples/hello-pwa/src/style.css`
- `lib/haruspex/examples/hello-tauri/package.json`
- `lib/haruspex/examples/hello-tauri/package-lock.json`
- `lib/haruspex/examples/hello-tauri/src/ui.tsx`
- `lib/haruspex/examples/hello-tauri/src-tauri/Cargo.toml`
- `lib/haruspex/examples/hello-tauri/src-tauri/capabilities/default.json`
- `lib/haruspex/examples/hello-tauri/src-tauri/src/shell.rs`
- `Cargo.lock`

## verification

- shared notification mapping and peer regression: 19 tests passed.
- sink lint, shell rustfmt, shared and example typechecks passed.
- shared library, hello-pwa, hello-tauri frontend and tauri shell builds passed.
- headless browser: zero permission requests on first load and on returning to an
  identity; "not now" persisted across reload; allow made one request on click.
- prompt restyle: reused `Button`, `Icon` and theme tokens; browser checks at
  1280, 375 and 320 px in dark and light themes showed no horizontal overflow.
  the allow and "not now" actions still behave as above; example build and
  example TypeScript check passed.
- dependency installation reported three high-severity npm audit findings; not
  investigated or automatically fixed.
- approximately +225/-5 lines excluding concurrent catalog/generated changes;
  most additions are new plugin lockfile entries, host wiring and tests.

## owner manual checklist

- [ ] with two identities, send a friend request and an outcome to each hidden
  hello-pwa and unfocused hello-tauri window; confirm one notification, its
  click focus/route, permission and "not now" persistence; repeat chat after
  peer notification producers and tauri chat forwarding exist.

## hooks

- `notificationSink(show)` consumes the peer's `Notification`; hosts subscribe
  with `peer.notifications.subscribe` and own display, focus and navigation.
