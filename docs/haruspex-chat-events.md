# haruspex chat events (CHAT-EVENTS-SPEC)

status: written 2026-12-26 for the owner (wave E, "chat features"). document only: no code, no fixtures, no manifests changed. it designs one versioned content model inside the sealed `haruspex:chat` content for replies, reactions, edits, deletes, and read receipts, and splits the work into the cards in section 14. progress and the files read: `docs/progress/CHAT-EVENTS-SPEC.md`.

legend: **[v]** verified in this checkout in this run; **[proposal]** a number or choice made here; a card that disagrees with a decision stops and reports.

no question blocks the cards: section 16 says why the two authority and ordering problems found here are closed by construction (derived ids and per-kind merge rules), and lists the non-blocking defaults the owner may still change.

## 0. decisions in one table

| id | decision | section |
|---|---|---|
| E1 | one content shape, `v: 2`, with a `kind` field: `text` (optional `reply`), `react`, `edit`, `delete`, `read`. version 1 is dropped without compatibility code (unreleased **[v: sealed-decisions.md]**) | 2 |
| E2 | **a message or event id is derived, never sent**: `id = hex(blake3("haruspex/chat-id/v1" 0x00 sender 0x00 nonce))[0..32]`, where `sender` is the identity the seal authenticated. nobody can produce an id that names another author's message | 2.2 |
| E3 | `edit` and `delete` name their target by **the author's own nonce** (`of`), so the target id is computed from the event's sealed sender: a non-author's edit addresses a message that cannot exist. authorization is structural, not a comparison of payload fields | 3 |
| E4 | the conversation comes from the seal (the sealed thread's audience), never from the payload; the 1:1 chat thread id is derived from the pair, so every device of both identities agrees on it | 2.3 |
| E5 | merge rules per kind, each convergent in any arrival order: reactions are last-writer-wins registers per (sender, message, key) with a per-register logical clock; edits are ordered by the author's `rev` (1 to 10, so the cap is a property of the event and converges); delete for everyone absorbs every later or earlier edit and reaction; receipts keep the newest | 4 |
| E6 | an event whose target is not held **waits** (bounded, 60 days), then applies in the same transaction that stores the target | 4.2 |
| E7 | own sibling devices are thread members and receive every own item: a sibling's own message or event is applied, not dropped (today it is dropped **[v]**) | 5 |
| E8 | unknown kinds, a newer `v`, or a `needs` field the reader does not know: acked, **kept** (bounded), never rendered or notified, and run again after an upgrade | 6 |
| E9 | caps that receivers enforce are protocol constants, not local limits (a local limit would let two receivers disagree) | 7 |
| E10 | only a `text` from another identity in an unmuted conversation can notify, sound, or count as unread; edit, reaction, receipt and delete never notify; delete removes a message from unread | 9 |
| E11 | every own content is one outbox item of the existing `chat-message` kind; its plaintext waits in one `chat_out` record until sealed (replaces `chat_sealed`, `outboxRef` and `findMessage`); an unsealed item for the same register (a reaction key, a thread's receipt, a message's edit) is replaced in place | 10 |
| E12 | delivery per recipient comes from carrier receipts per envelope (no new event); read comes from `read` events; a relay-held item stays "sent" until that reader's receipt (honest limit) | 11 |
| E13 | edit and delete rewrite the stored history entry in place: one store-port addition, `replaceOrdered`, in both languages and all three adapters | 12 |

## 1. what exists (facts this spec builds on)

- the content inside the seal is `{ v: 1, threadId, messageId, sentAt, text }`, parsed strictly (`z.strictObject` in `ts/src/peer/core/chat/service.ts`, `deny_unknown_fields` on `ChatContent` in `rust/src/peer/core/chat/send.rs`); anything with `v !== 1` is dropped **[v]**.
- a message whose sender is this identity is dropped as "history sync, not chat" (`storeReceived` in ts, `send.rs` near line 354) **[v]**.
- the seal manager's `Delivery` carries `thread` (`rust/src/seal/manager/types.rs`), but `OpenedChat` hands the chat only the sender identity, the content type and the body **[v]**.
- history is an append-only ordered stream (`putOrdered`, `pageOrdered` on `SocialTransaction`); an own message's delivery status lives beside it in `chat_status` **[v]**.
- the outbox refuses a duplicate id and counts `outboxPending` and `outboxPerTarget`; failed items surface as inbox `request-failed` rows (`failedRows`) **[v]**.
- chat raises no notification yet; NOTIFY-EX-LITE and NOTIFY-UI add it **[v]**.
- the backup bundle holds no chat history in v1 (sealed plan 3.2 and 3.14) **[v]**.
- the seal may deliver one message twice (R8, sealed contracts 6.6): "every content type used in a thread carries an id in its body and is applied once per id" **[v]**.
- the ui already has reaction chips with `key`, `count`, `mine`, `senders` and per-message `readers` (stacked avatars) in `ts/src/solid/ui/chat/types.ts` **[v]**; the capabilities `reactions`, `chatDelivery`, `readMarkers` are still `not_implemented` in `ts/src/peer/api.ts` **[v]**.

## 2. the content model

### 2.1 shape

canonical json is not required (the content is sealed, not signed separately; MLS authenticates the sender). plain json, utf-8.

```
ChatContent = {
  v: 2,                          // the major version of this model; additive change never bumps it
  nonce: string,                 // 32 lowercase hex chars (16 random bytes); unique per author
  at: int,                       // sender milliseconds; see 4 for how each kind uses it
  kind: string,                  // "text" | "react" | "edit" | "delete" | "read" | a later kind
  needs?: string[],              // fields a reader must understand to apply this content (6)
  ext?: Ext,                     // namespaced app data, the record `Ext` shape (6)
  ...the fields of the kind
}

text   { text: string, reply?: { to: id, quote?: string } }
react  { to: id, key: string, on: boolean }
edit   { of: nonce, rev: int, text: string }
delete { of: nonce }                                   // for everyone; "delete for me" never leaves the device
read   { to: id }                                      // "i have read up to this message"
```

`id` below always means the derived id of 2.2. there is no `threadId`, `messageId` or `sentAt` field any more; `at` replaces `sentAt`.

### 2.2 derived ids (E2)

```
id(sender, nonce) = hex(blake3(UTF8("haruspex/chat-id/v1") || 0x00 || UTF8(sender) || 0x00 || UTF8(nonce)))[0..32]
```

`sender` is the peer key text of the identity the seal authenticated (`OpenedChat.sender`), never a payload field. every receiver and every sibling computes the same id, so references (`reply.to`, `react.to`, `read.to`), cursors (`chat_read`, read markers) and storage keys use it. the content of an event also has an id (its own nonce), used only to dedupe and to order ties.

why: today a sender chooses `messageId`. in a group, a member who has seen alice's message can send bob, earlier, a message with the same id; bob keeps the first and drops alice's as a duplicate, and every later edit or reply then points at the squatter's text. with derived ids the squatter's copy gets a different id. in 1:1 the same holds between a friend and one's own devices.

the nonce is 16 bytes from the core's id source; production ids must be random (two devices of one identity must never repeat a nonce). duplicates from R8 carry the same nonce, so they collapse to one id.

### 2.3 the conversation (E4)

the conversation a content belongs to is the sealed thread's audience, which the seal knows and the payload cannot change:
- a pair thread: the other identity. `OpenedChat` gains `peer: PeerKey` (the identity of the pair that is not this one; for a sibling's own item it is the friend). the rust `SealPort::open` gains the same field from `Delivery.thread` and the thread's `peer_identity`.
- a group thread (CHAT-2): the group id, as `group` instead of `peer`.

the 1:1 chat thread id is derived, so no hint travels and no "both opened at once" repair is needed (the assumption in `threadWith` and `storeReceived` goes away):

```
pairThread(a, b) = hex(blake3(UTF8("haruspex/chat-thread/v1") || 0x00 || UTF8(min(a, b)) || 0x00 || UTF8(max(a, b))))[0..32]
```

`min` and `max` compare the peer key texts as strings. a group chat thread id is the group id. new domain strings for the registry in sealed contracts 1.1: `haruspex/chat-id/v1`, `haruspex/chat-thread/v1` (the cards add the two rows).

### 2.4 parsing

1. the body is utf-8 json of at most `CHAT_CONTENT_MAX` bytes (7); otherwise dropped (acked, counted).
2. `v` must be an integer; `v < 2` is dropped; `v > 2` is kept as unknown (6).
3. `nonce` must match `^[0-9a-f]{32}$`, `at` a non-negative safe integer, `kind` a string of 1 to 32 chars; otherwise dropped.
4. a `needs` entry the reader does not know, or an unknown `kind`: kept as unknown.
5. the fields of a known kind are validated by type and limit; a failure drops the content. unknown top-level fields of a known kind are ignored, not stored (so an additive optional field never needs a version).

the content parser is loose (ts `z.object`, rust without `deny_unknown_fields`); the stored records stay strict, as today.

## 3. authorization

the only trusted inputs are the seal's results: the sending identity (MLS leaf credential checked against the allowed devices, sealed contracts 6.2 item 4) and the conversation (2.3). nothing in the payload names an author.

| kind | who may send it | how it is checked |
|---|---|---|
| `text` | a member of the conversation | the existing friend check (1:1) or group membership (CHAT-2), with the sealed sender; this identity's own siblings too (5) |
| `react` | a member | as `text`; the register is keyed by the sealed sender, so one member can only set their own reactions |
| `edit`, `delete` | the author only | **structural**: the target is `id(sender, of)`. a non-author's event names an id that is not the target (it names a message of their own, which may not exist); it waits (4.2) and expires. a held target must also be a `text` |
| `read` | a member | the register is keyed by the sealed sender; this identity's own receipts are ignored on its siblings (5) |

rules that follow:
- the author is the **identity**, so any of the author's devices may edit or delete; a removed device cannot (the seal refuses it from the removal on).
- a reply's `quote` is untrusted text: shown only while the parent is not held, never with an author name, and dropped when the parent arrives or is deleted.
- moderation (an admin deleting another member's message) is **not** in this model: it needs the group log's authority (GROUP-LOG-SPEC) and will be a later kind with its own rule; readers of this version keep it as unknown.

## 4. applying content

### 4.1 per-kind merge rules (E5)

each rule gives the same result for any arrival order and any number of duplicates, which is what R8 and relays (oldest first, across relays in any order) require.

| kind | state it touches | rule |
|---|---|---|
| `text` | the history entry `id` | first write wins (`putOrdered` refuses a held id); duplicates are no-ops |
| `react` | register `(target, sender, key)` = `{ on, at, nonce }` | the larger `(at, nonce)` wins; an `on: false` that arrives first is kept, so a late older `on: true` loses |
| `edit` | the target's text and `edit = { rev, at, nonce }` | the larger `(rev, at, nonce)` wins; `rev` outside 1 to `CHAT_EDIT_MAX` is dropped; an edit never changes `reply` |
| `delete` | the target becomes a tombstone | absorbing: text, quote, `ext`, reactions and waiting events for it are removed; every later edit or reaction for it is dropped; a second delete is a no-op |
| `read` | register `(conversation, sender)` = the cursor of `to` | the later cursor in this device's history order wins |

**clocks.** `at` is the sender's clock, trusted only for the sender's own registers. so a sender never goes backwards on a register it has seen: an own reaction uses `at = max(now, register.at + 1)`, an own edit uses `rev = current.rev + 1`. siblings see each other's events through the thread (5), so a device whose clock runs an hour slow can still remove a reaction its sibling added. receivers do **not** clamp `at` for registers (clamping to each receiver's clock would make receivers disagree); the display clamp `CHAT_CLOCK_SKEW_MS` stays for ordering `text` in the history, as today.

### 4.2 out-of-order arrival (E6)

an event whose target id is not held is stored in `chat_waiting`, keyed by the target id, with its sealed sender and conversation. when a `text` with that id is stored, its waiting events are applied in the same transaction, in `(at, nonce)` order (the rules are order-free; the order only makes transcripts stable). a waiting `read` is replaced by a newer waiting `read` of the same sender in the same conversation.

bounds (protocol-independent, local): `CHAT_WAITING_PER_TARGET` 32, `CHAT_WAITING_PER_SENDER` 256 per conversation, `CHAT_WAITING_TOTAL` 4,096, each kept `CHAT_WAITING_MS` 60 days (the relay's maximum item ttl, so a delete outlives the text it deletes). over a bound, the oldest is dropped and counted. waiting is never notified or rendered.

a waiting `delete` that meets its text writes the tombstone directly: the text is never stored.

### 4.3 the matrix

| target state | `text` reply to it | `react` | `edit` | `delete` | `read` |
|---|---|---|---|---|---|
| not held | stored with its quote | waits | waits | waits | waits (newest per sender) |
| held | stored, quote dropped | applies | applies (author only, by construction) | tombstone | applies |
| deleted for everyone | stored, shown as a reply to a deleted message | dropped | dropped | no-op | applies |
| deleted for me (this device) | stored, shown as a reply to a deleted message | dropped | dropped | becomes for everyone | applies |

every processed content is acked to the relay (`taken`), including dropped, waiting and unknown ones: the chat layer keeps what it needs; the relay copy has no further use.

## 5. multi-device and backup

- **siblings are members.** every device of both identities with a ticket is a leaf of the pair thread (sealed plan 2.4), and the seal puts every item to every allowed member device. a sibling's own `text`, `react`, `edit` and `delete` are applied exactly as a friend's (E7): the identity's devices converge on the same history, reactions and edits.
- **read state between own devices** stays the synced `chat_read` record (one writer per concept); a `read` event from one's own identity is ignored by its siblings, and is sent only for the friend (and, in groups, the members).
- **a device that joins later** reads only what is sent after it joins (MLS); events for older messages wait and expire. history transfer between own devices is not in this spec (a later card; the backup dataset below is one way).
- **delete for me** stays on the device (owner default). a later sync kind (`chat_hidden`, through the device sync like `chat_read`) can carry it to siblings if the owner wants; it is listed in 15.
- **backup.** v1 has no chat dataset. when the planned `chat` dataset arrives (plan 3.14, off in v1), it holds the projected state (text after edits, tombstones without text, reaction registers, read registers), never deleted text, and is replaced in place (slot "latest"), so a backup put before a delete keeps that text only until the next put.
- **honest copy for delete for everyone** (one ui line, key `chat-delete-everyone-note`): "deletes it for everyone in this chat. copies saved elsewhere may remain." the reasons, for the doc, not the ui: a device offline for longer than the relay ttl, a device removed from the thread before the delete, a screenshot, an export, an earlier backup, a modified client.

## 6. forward compatibility (E8)

- **unknown content is kept**: a `kind` this version does not know, a `v` above 2, or a `needs` entry it does not understand goes to `chat_unknown` with its sealed sender and conversation, is acked, is never rendered, notified or counted as unread, and is run through the receive pipeline again at start when the app version differs from the one that stored it. bounds: `CHAT_UNKNOWN_TOTAL` 512 and 1 MiB, each kept 30 days (sealed plan 1.6 keeps unregistered content types 30 days too).
- **additive fields** need no version: a reader ignores unknown top-level fields of a known kind. a field that changes the meaning of a kind (for example an ephemeral flag that requires deletion) is listed in `needs`, which turns the content into unknown for readers that do not know it.
- **`ext`** is for apps (the owner's rule that apps extend core models): namespaced data in the existing record `Ext` shape, kept on the stored message and handed to the app unchanged, at most `CHAT_EXT_MAX` bytes. haruspex never reads it.
- **mentions** (parked): a later optional `mentions: [identity]` on `text`. old readers ignore it; it may later let a mention through a mute.
- the `haruspex:chat` row in the content-type registry (sealed plan 1.6, SEAL-ONE): shapes `["thread"]`, `maxBytes` `CHAT_CONTENT_MAX`.

## 7. size limits (E9)

protocol constants (the same in ts and rust, one place each, in the chat content module):

| constant | value [proposal] | enforced by | why |
|---|---|---|---|
| `CHAT_CONTENT_MAX` | 32 KiB of json | sender and receiver | 4,000 code points of text at 4 bytes each plus json escapes fit; far below the 64 KiB `haruspex:mls` payload cap |
| text length | the `chatText` bound, 4,000 code points (existing) | sender; receiver by its local `chatText`, as today | unchanged |
| `CHAT_QUOTE_MAX` | 140 code points | sender trims; receiver drops longer | a snippet, not a copy |
| reaction `key` | 1 to 64 utf-8 bytes, no control characters, not only whitespace | both | covers long emoji sequences (zwj families, flags, skin tones) without a unicode segmenter dependency; what the key looks like is the host's choice |
| `CHAT_REACTIONS_PER_SENDER` | 16 keys on at once per sender per message | sender | the picker stops; a receiver does not refuse (that would diverge) |
| `CHAT_REGISTERS_PER_SENDER` | 32 registers per sender per message | receiver drops new keys past it | storage bound; affects only a misbehaving sender's own reactions |
| `CHAT_EDIT_MAX` | 10 (`rev` 1 to 10) | both | the owner's count cap; it is a property of the event, so it converges |
| `CHAT_EXT_MAX` | 2 KiB of json | both | app data is small; larger data is an app content type of its own |
| `needs` | at most 8 entries of 1 to 32 chars | receiver | bound |

local bounds (policy, may differ per device): the waiting and unknown bounds in 4.2 and 6, and the existing `chatPending`, `outboxPending`, `outboxPerTarget`.

## 8. group compatibility

the model has nothing pair-specific: the conversation is the seal's audience (2.3), registers are keyed by sender identity, and authorization does not look at membership beyond "is a member".
- **ids** (2.2) matter most in groups: they stop a member squatting another member's message.
- **receipts in groups** are "seen by N" later; until then `read` is not sent in group threads (11).
- **delivery per recipient** matters most in groups and needs no new event (11).
- **a member removed** sends nothing more (the seal refuses it); what it sent before stays. its reactions stay (they are history), shown under its unverified key when no profile is known (sealed plan 2.7: never present an unknown member as a named person).
- **moderation** waits for GROUP-LOG (3).
- **flooding** by one member is bounded per sender (4.2, 7).

## 9. notifications, unread, mute and sounds (E10)

| content | notification | sound "new chat message" | unread |
|---|---|---|---|
| `text` (and a reply) from another identity, conversation not muted | yes, under the core's preview rules (no message text while hide-preview is on) | yes | +1 |
| the same, conversation muted | no | no | +1 (NOTIFY-UI: unread still shows) |
| `text` from one's own sibling | no | no | no |
| `react`, `edit`, `read`, unknown, anything applied from waiting | never | never | unchanged (an edited unread message stays unread, once) |
| `delete` for everyone | never | never | the message leaves unread |
| delete for me | n/a | n/a | the message leaves unread |

a notification already shown for a message that is then deleted is not retracted in the MVP: the default text has no message preview, so nothing leaks. retracting it and letting a reply or mention through a mute go to the "notifications later" list (docs/haruspex-gaps.md).

## 10. the outbox (E11)

- **every own content is one outbox item** of the existing kind `chat-message`, inserted in the same transaction as its local effect (the own message stored, the register or the edit applied), so the sender sees its own reaction or edit at once and a crash leaves either both or neither.
- **plaintext until sealed lives in one record.** `chat_out` (keyed by the outbox item id) holds `{ conversation, content }` until the item is sealed, then `{ items }` (ciphertext only, as `chat_sealed` does today), and is deleted once every item is carried. this replaces `chat_sealed`, `outboxRef` and `findMessage`: one path for every kind.
- **replace while unsealed.** an own `react` for the same `(target, key)`, an own `read` for the same conversation, or an own `edit` for the same target, while an earlier item for it is still unsealed, replaces that item's content instead of adding one (a toggle storm costs one item; a replaced edit keeps its `rev`, so the cap is not spent). once sealed, a new item is added.
- **receipts** expire after one day and fail silently. reactions, edits and deletes use the default schedule (30 days).
- **failures show in the thread, not the inbox.** a failed `text` keeps today's failed status and retry on the message; a failed event marks the target with a "not sent" state and the same retry. chat items are filtered out of `failedRows` (today a failed chat message would show as a `request-failed` inbox row).
- **outbox order is not delivery order**: an edit may leave before its text after a retry; receivers wait (4.2).
- **restart**: OUTBOX-PERSIST makes items survive restart; `chat_out` already persists the content.
- `chatPending` counts `text`, `react`, `edit` and `delete` items of a conversation; receipts do not count.

## 11. delivery and read rendering (the owner's defaults)

- **delivered, per recipient.** a carrier receipt is per envelope (`to` identity, `device`). an own message records per other identity `held` (a relay took it) or `delivered` (a device confirmed it), excluding this identity's own devices. the aggregate status stays `pending | sent | delivered | failed`: `delivered` when every other member identity has a delivered device, `sent` when all envelopes were handed over and some were only held.
- **honest limit:** a relay-held item never becomes `delivered` from the transport (there is no pickup notice and the owner chose no delivery event). a reader's `read` that covers the message implies delivery for that reader. so the ui shows "sent" (held), "delivered to ..." and "read by ...".
- **rows:** under the newest own message each reader has read, the stacked-avatar row from the storybook thread ("read by sluggo, rollo and 3 more"), using the existing `readers` prop; in groups the same row shape lists "delivered to ..." on the newest own message that is not read by everyone.
- **when `read` is sent:** when the read marker moves forward (`markRead`) past a message from another identity, a `read` for the newest such message, coalesced by the outbox rule in 10. never in a group thread until "seen by N" is built; never for own messages.
- **the privacy setting** (not MVP): on by default in 1:1; off means this identity neither sends `read` nor shows received ones (reciprocal). CHAT-EVENTS-2 adds it last and only if it is one field and one row in the existing privacy settings; otherwise the default ships alone and the setting is parked.

## 12. storage (E13)

record kinds (opaque social records unless named otherwise; all local, none synced, none in the v1 backup):

| record | key | holds | replaces |
|---|---|---|---|
| `chat_message` (ordered stream, existing) | message id in the conversation stream | the message as now, plus `reply?: { to }`, `edit?: { rev, at, nonce }`, `deleted?: { at, scope: "everyone" \| "me" }`, `ext?`; a tombstone keeps id, author and `at`, with empty text | |
| `chat_marks` | message id | `reactions` registers, `quotes` (reply id to quote, only while this message is not held), `delivery` per recipient and the aggregate status | `chat_status` |
| `chat_reads` | conversation id | the newest `read` cursor per other identity | |
| `chat_waiting` | target id | waiting events (4.2) | |
| `chat_unknown` | content id | kept unknown content (6) | |
| `chat_out` | outbox item id | plaintext until sealed, then ciphertext (10) | `chat_sealed` |

**the store port addition.** edit and delete rewrite the history entry in place, so the plaintext of a deleted message is gone from the store, not hidden by an overlay:

```
replaceOrdered(kind, stream, entry): Promise<boolean>   // same id and same `at`; false when the id is not held
```

on `SocialTransaction` in ts and the rust `contract.rs` twin, implemented in memory, idb and sqlite, with a case in the social conformance suite (ts `social/store/ordered.test.ts`, rust `testing/conformance/social.rs`). honest limit for the doc: sqlite frees the old row but does not zero the page unless `secure_delete` is on (the seal store sets it, the social store does not); indexeddb may keep replaced values until compaction (the same note as sealed plan 2.10).

## 13. the facade, events and bridge

```ts
interface ChatSendInput { readonly text: string; readonly replyTo?: string; readonly ext?: Ext }
interface PeerChat {
  // existing: threads, messages, markRead (now also sends `read`, 11), open, send, receive, subscribe
  react(thread: string, message: string, key: string, on: boolean): Promise<ChatResult>;
  edit(thread: string, message: string, text: string): Promise<ChatResult>;
  remove(thread: string, message: string, scope: "everyone" | "me"): Promise<ChatResult>;
}
```

- `ChatFailureReason` gains `not_author` (edit or delete for everyone of another's message, refused before anything is written), `edit_limit` (rev would pass `CHAT_EDIT_MAX`), `deleted` (the target is a tombstone), `invalid_reaction` (the key fails 7).
- `StoredChatMessage` gains optional `reply?: { to, quote?, state: "held" | "missing" | "deleted" }`, `edited?: { at, count }`, `deleted?: "everyone" | "me"`, `reactions?: readonly { key, by: readonly PeerKey[] }[]`, `delivery?: Record<PeerKey, "held" | "delivered">`, `ext?`. pages still return tombstones (flagged, no text) so a headless app decides how to show them; the solid projection hides `deleted: "me"` rows.
- `ThreadSummary` gains `readBy?: Record<PeerKey, ChatCursor>`.
- `ChatEvent` gains `{ type: "chat.changed", thread, message }` (a reaction, edit, delete or receipt changed what a message shows); `CHAT_EVENTS` and the remote event union add it.
- bridge (rust `peer/bridge/chat.rs`) and remote (`ts/src/peer/chat-remote.ts`): `chat_send` gains `replyTo?` and `ext?`; new `chat_react {thread, message, key, on}`, `chat_edit {thread, message, text}`, `chat_remove {thread, message, scope}`; the doc comment list in `rust/src/peer/bridge.rs` gains the three.
- capabilities: `reactions` when CHAT-EVENTS-1b lands, `chatDelivery` and `readMarkers` when CHAT-EVENTS-2 lands.
- the ui maps `reactions` to the existing `ChatReaction` chips (`count` = `by.length`, `mine` = `by` includes self, `senders` = names) and `readBy` to `readers`; no new ui type.
- headless first: the merge rules are pure functions in their own file (`chat/apply.{ts,rs}`: state and content in, changes out; no clock, no io), so a host can project chat without the solid layer.
- `lib/haruspex/docs/social-api.md` gets the facade text in each card.

hooks: `peer.chat.react`, `peer.chat.edit`, `peer.chat.remove`, `peer.chat.send({ text, replyTo, ext })`, `peer.chat.markRead`, `peer.chat.subscribe` (`chat.changed`), `ChatSendInput.ext` for app data.

## 14. fixtures and cards

### 14.1 fixtures (shared by rust and ts; rust writes them, ts reads them)

content and id vectors, `rust/fixtures/chat/`:
- `ids.json`: `(sender, nonce) -> id` and `(a, b) -> pairThread` vectors, including swapped pair order.
- `content.json`: each case is `{ name, sender, body, expect: { kind, id } | "dropped" | "unknown" }`: every kind valid; `v: 1` dropped; `v: 3` unknown; unknown kind unknown; unknown `needs` unknown; known `needs` applied; extra top-level field ignored; bad nonce, negative `at`, oversize body, quote too long, empty or control-character reaction key, 65-byte key, `rev` 0 and 11, `ext` over 2 KiB: dropped.
- `apply.json`: start state, a set of contents with senders, the expected projection. the runner applies **every permutation** of each set (sets of at most 5) with each content once and once duplicated, and expects the same projection every time. sets: react add and remove (same and swapped `at`); two siblings' reactions with the logical clock; edits rev 1, 2 and a concurrent rev 2 tie; edit then delete; delete then edit; delete before text; forged edit (non-author `of`); reply before parent then parent; read older after newer; events for a target that never arrives.

shared peer scenarios, `rust/fixtures/scenarios/` (the step vocabulary of the sealed scenarios; each new scenario fails before its card):

| scenario | card | expect |
|---|---|---|
| `chat-sibling-own-message` | 1a | a2 shows the text a1 sent, in the same derived thread |
| `chat-duplicate-content` | 1a | an item sealed again (R8) is stored once |
| `chat-id-squat` | 1a | a member's copy of another's nonce gets a different id; the real message is stored and addressable |
| `chat-unknown-kind-kept` | 1a | unknown kind acked, not shown, applied after an upgrade step |
| `chat-reply-held-parent`, `chat-reply-missing-parent` | 1b | quote used only while the parent is missing, dropped when it arrives |
| `chat-react-roundtrip`, `chat-react-out-of-order`, `chat-react-sibling-clock` | 1b | add and remove converge; a slow sibling clock still removes |
| `chat-react-before-target` | 1b | the reaction waits, then shows |
| `chat-edit-by-author`, `chat-edit-forged` | 3 | the author's edit shows `edited`; a friend's edit of it never applies and expires |
| `chat-edit-before-original`, `chat-edit-concurrent-siblings`, `chat-edit-over-cap` | 3 | waits then applies; the larger `(rev, at, nonce)` wins; `rev` 11 dropped |
| `chat-delete-everyone`, `chat-delete-then-late-edit`, `chat-delete-before-original` | 3 | text gone from the store (checked through the store), late edit dropped, text never written |
| `chat-delete-for-me`, `chat-delete-clears-unread-and-quote` | 3 | local only; unread drops; quotes of it are gone |
| `chat-edit-no-notify` | 3 | an edit and a reaction raise no notification and change no unread |
| `chat-receipt-advances`, `chat-receipt-older-ignored`, `chat-receipt-coalesced` | 2 | newest wins; one outbox item for a burst of markRead |
| `chat-receipt-own-sibling-ignored`, `chat-receipt-group-not-sent` | 2 | |
| `chat-delivered-per-recipient` | 2 | direct ack shows delivered, relay-held shows sent, a receipt upgrades it to read |

### 14.2 cards

order: 1a, then 1b, then 3, then 2 (the owner: receipts last). every card: rust first, then the ts twin from the shared fixtures, then the doc text (social-api.md, the domain registry rows in sealed contracts 1.1); split rust and ts into two runs when a run would pass an hour. the golf and headless rules of the worker brief apply; report lines added and removed.

**CHAT-EVENTS-1a: the content model and the receive pipeline (High; authorization core).**
- the content module (`chat/content.{ts,rs}`): parse and build `ChatContent` v2, the constants of 7, `id()` and `pairThread()`; version 1 code deleted.
- `OpenedChat.peer` from the seal (ts `peer/chat.ts`, `peer/core/chat/seal.ts`; rust `peer/core/chat/mod.rs`, `seal.rs`); the conversation from the seal; derived thread ids (delete the "both opened at once" paths in `threadWith`/`storeReceived` and rust `send.rs`).
- accept own siblings (E7); `chat_waiting` and `chat_unknown` with their bounds; the pure `chat/apply.{ts,rs}` for `text` only.
- `chat_out` replacing `chat_sealed`, `outboxRef`, `findMessage`; chat kinds out of `failedRows`.
- the seed world (`peer/bootstrap/world/seed.ts` and the rust twin) writes derived thread ids.
- fixtures: `ids.json`, `content.json`, the 1a scenarios.
- files: `ts/src/peer/chat.ts`, `ts/src/peer/core/chat/{service,records,seal}.ts` plus new `content.ts`, `apply.ts`, `ts/src/peer/core/notifications/sources.ts` (failedRows filter), the seed; rust `peer/core/chat/{mod,send,records,seal}.rs` plus new `content.rs`, `apply.rs`; fixtures. watch: `service.ts` is 417 lines and grows; move the receive path to its own file rather than past 600.

**CHAT-EVENTS-1b: replies and reactions (Standard).**
- `reply` on send and receive, quotes in `chat_marks`; `react` with the logical clock and the replace-while-unsealed rule; `chat_marks` replacing `chat_status` (status moves in unchanged).
- the projection into pages (`reply`, `reactions`), `chat.changed`, facade `react`, `send({ replyTo, ext })`; bridge `chat_react`, `chat_send` params; remote; capability `reactions`.
- `apply.json` reaction and reply sets; the 1b scenarios.

**CHAT-EVENTS-3: edit and delete (Standard; authorization is structural from 1a).**
- `replaceOrdered` on the store port, three adapters per language, the conformance case.
- `edit` (rev, cap, `edited`), `delete` for everyone (tombstone, quotes and waiting removed, unread), delete for me (local), facade `edit` and `remove`, the failure reasons, bridge `chat_edit`/`chat_remove`, remote; the `chat-delete-everyone-note` catalog key.
- `apply.json` edit and delete sets; the 3 scenarios, including forged edit, edit before original, delete then late edit.

**CHAT-EVENTS-2: read receipts and delivery per recipient (Standard; last).**
- `read` send (coalesced, 1:1 only) and receive, `chat_reads`, `ThreadSummary.readBy`; delivery per recipient in `chat_marks` from carrier receipts; the aggregate status rule of 11.
- capabilities `chatDelivery` and `readMarkers`; the privacy setting last and only as cheap as 11 says.
- the 2 scenarios.

CHAT-ACTIONS-UI binds the facade (it may start on fake data now; the data shapes in 13 are what it will get).

## 15. defaults taken (the owner may change any; none blocks a card)

1. reactions: up to 16 keys per sender per message (Slack-like), not Signal's one. one key per sender is a sender-side constant change.
2. edits: count cap 10, no time window; no edit history kept or shown (only `edited` and the count).
3. delete for me stays on the device; a sync kind for it is a later small card.
4. a relay-held message stays "sent" until a receipt; no delivery event (the owner's choice, honest limit in 11).
5. chat failures move from the inbox to the thread (10).
6. receipts are not sent in group threads until "seen by N".
7. a notification is not retracted after a delete; mentions and replies do not break a mute (both to the "notifications later" list).

## 16. questions

none blocking. the two problems that could have been authority or ordering questions are closed here:
- **who authored the target** (an edit or delete from a non-author, or a member squatting a message id in a group): closed by derived ids (2.2) and by naming edit and delete targets by the author's own nonce (E3); no payload field is trusted and no comparison can be skipped.
- **order of concurrent changes** (reaction toggles across devices with skewed clocks, concurrent edits from two siblings, delete racing an edit, events before their target): closed by per-kind rules that are convergent in any order (4.1), checked by the permutation runner on `apply.json` (14.1), with waiting for the target (4.2).

what this spec does not decide, because it belongs to other specs: moderation and group membership authority (GROUP-LOG-SPEC), the order of MLS commits (sealed contracts 6.6), and history transfer to a new device.
