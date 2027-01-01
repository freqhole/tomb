# CHAT-ACTIONS-UI (orchestrator progress)

effort: High. owns `lib/haruspex/ts/src/solid/ui/chat/` and its stories; SETTINGS-2 owns settings/. no git mutations; the owner commits.
events are not built (CHAT-EVENTS-SPEC wrote docs/haruspex-chat-events.md): ui runs on fake data with typed callbacks marked `needs: peer.chat.<event>`.

| card | status | last update |
| --- | --- | --- |
| survey + reuse list | done | 2026-12-26 |
| first pass (types, row actions, menu, composer context, delete confirm, renderings, delivery, jump, who reacted) | done, oracle green for chat; waiting on owner review | 2026-12-26 |
| revision: seen alongside delivery (1:1 read by + gutter check, group preview with both rows) | done, chat stories 98/98, vitest, typecheck, lint, tokens, colors, snapshot, storybook build green | 2026-12-26 |

## assumptions
- UI-E edits in chat/ are uncommitted in the tree; build on top of them, never revert.

## decisions
reuse list (golf):
- one menu: patterns `Menu` (kobalte DropdownMenu) gains controlled `open`/`onOpenChange` and an anchor point (kobalte `getAnchorRect`); the "more" button, right click, touch long-press and the ContextMenu / shift+F10 key all open that one menu. no new menu component, no second context-menu tree per row.
- long-press: patterns `holdHandlers` (pill-bar/long-press.ts), touch pointers only. the touch long-press in `createMessageReaction` is deleted (it opened the reaction overlay; long-press now opens the menu, whose "react" item opens the overlay).
- reaction overlay: the existing `ChatReactionOverlay` and `createMessageReaction` (active/open/close only), moved inside `ChatThread` behind `quickReactions` + `renderFullPicker` props; the stories-only `ReactionThread` composition is deleted.
- delete confirm: inline under the row, same shape as `shared/confirm-removal` (hx-flow-notice + hx-actions), one line of copy.
- receipts: `placeReadReceipts` generalized; the readers row renders "delivered to" with the same `MemberAvatarStack`.
- icons: reply, edit, trash added to the primitives icon registry (registry seam).

design (headless-first):
- data (types.ts, optional, from spec 13): `reply {id, sender?, text?, state: held|missing|deleted}`, `edited {count}`, `deleted` (everyone; "me" rows are hidden by the projection), `deliveredTo` (groups). reactions stay `ChatReaction` (senders = who reacted).
- `ChatMessageActions` (row/thread prop): `onReply` needs peer.chat.send({replyTo}), `onEdit` needs peer.chat.edit, `onDelete(message, "everyone"|"me")` needs peer.chat.remove, `onCopy` (works today). an action shows only when its callback is given; edit and delete-for-everyone only on own messages; edit hidden at the cap (10); tombstones get no actions.
- `createChatCompose()` headless controller: reply target, edit target, cancel, and what the composer shows; the composer gets one `context` prop (reply quote or "editing") with cancel and escape.
- one row-actions css rule: `.hx-chat-messages__actions` and the reactions add chip share one visibility rule (hover or focus-within on hover devices, focus-within or open on touch).
- jump to quote: `ThreadList` gets a `scrollTo(key)` handle via a ref prop; the row flashes (`data-flash`), focus moves to it. missing/deleted quotes are not buttons.
- delivery rows: groups only, "delivered to ..." under the newest own message with `deliveredTo`; no read receipts sent in groups yet (spec 11).
- seen next to delivery (revision): a row can carry both receipt rows, "read by ..." then "delivered to ...", one `ChatReceiptRow` (same `MemberAvatarStack`). `placeDelivery` drops anyone who read that message or a later one (a read implies delivery, spec 11); read by all means no delivery row. 1:1 shows "read by" rows plus the gutter check (sent = relay held, delivered); groups get the same two rows when "seen by N" lands (shown as a preview story).

changed while building:
- the reaction overlay's trigger component (`ChatReactionTrigger`) is deleted, not just its long-press; the add chip and the bar's react button open the overlay through `ChatThread`. the stories `ReactionThread` stays as a thin wrapper (castAvatar + ChatThread props) so the existing reaction scenarios keep their names.
- who reacted: a chip's accessible name stays "emoji, n reactions" (axe label-content-name-mismatch forbids dropping the visible count); its title, which is also its description, is "emoji from a, b". a hold or right click on a chip writes that line under the row (`role="status"`), for touch. chips carry `data-own-menu` so the row menu leaves them alone.
- the reveal rule lives in `chat/thread/message-actions.css` (both the bar and the add chip); it fades, so plays wait for opacity.
- `createChatCompose().submit` clears the draft after a send, a reply, or a save.
- delete confirm uses the `Button` primitive (secondary + danger); `hx-button` classes only exist in settings.css.
- a second right click within the hold dedupe window reopens the menu (contextmenu checks `menu.open()` itself).

## stories
`Components/Chat/Message actions` (stories/components/chat/message-actions.stories.tsx, fake events, 16-key cap enforced in the harness):
- message actions (overview), hover bar and more menu, their message menu, delete confirmation, reply and jump to the quote, edit in the composer, who reacted, delivered and seen in a 1:1 (`seenThread`), delivered and seen in a group (preview, `groupSeenThread`), at 360, 720 and 1280 px.
- existing `Components/Chat/Thread` reaction stories updated to the unified bar and chip.

## questions open
- Q1 quick-reaction strip at the top of the right-click / long-press menu, or keep just the "react" item (built: the item).
- Q2 who reacted on touch: inline line under the row (built) or a sheet listing each reaction's people.
- Q3 group "seen": when reads arrive in groups, keep the two rows under the newest message (preview built), or show only "seen by N" there with the names behind a tap.

## left
- facade wiring in peer-chat for reply, edit, delete and react once peer.chat.* lands (only copy is wired).
- view-model mapping of reply / edited / deleted / deliveredTo in `panel/view-models/chat.ts`.
- swap `CHAT_EDIT_LIMIT` for the events module's `CHAT_EDIT_MAX`; enforce the 16-key cap in the real picker.
- tell CHAT-EVENTS-3 that `chat-delete-everyone-note` exists.
- maybe fold friend-context-menu into the patterns Menu (same controlled + anchor shape).
- the 360/720/1280 story frames are widths only: media queries follow the iframe viewport.
- not mine, seen in the full storybook run: `stories/scenarios/chat/chat-inline` workspace stories fail because `SettingsTab` (social-panel/settings-tab.tsx:38, SETTINGS-2's uncommitted change) throws `'revoke' in undefined`.

## files touched
- created: chat/thread/{message-actions.tsx, message-actions.css, reply-quote.tsx}, chat/reactions/reaction-layer.tsx, chat/composer/compose-state.ts, stories/components/chat/message-actions.stories.tsx
- edited: chat/{types.ts, peer-chat.tsx}, chat/thread/{message-row, message-list, thread, thread-logic}.tsx/ts + tests, chat/composer/composer.tsx + test, chat/reactions/{message-reaction.ts, reaction-row.tsx, reaction-overlay.tsx, reactions.css} + test, patterns/menu, list/thread-list.tsx, primitives/icon, ui/index.ts, theme.css, public-surface/solid-ui.txt, rust/i18n haruspex.ftl (+generated), stories/components/chat/{fixtures.ts, reaction-thread.tsx, thread.stories.tsx}
- docs/progress/CHAT-ACTIONS-UI.md
