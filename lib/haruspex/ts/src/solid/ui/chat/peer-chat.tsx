import { batch, createEffect, createMemo, createResource, createSignal, onCleanup, Show, useContext, type JSX } from "solid-js";
import { logger } from "../../../log.js";
import { parsePeerKey } from "../../../identity/foundation/index.js";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import { chatMessage } from "../../../panel/view-models/chat.js";
import type { Peer, PeerSnapshot } from "../../../peer/api.js";
import { FRIENDSHIP_CONTENT_TYPE, type ChatCursor, type ChatFailureReason, type ChatThreadView, type StoredChatMessage } from "../../../peer/chat.js";
import { useDateFormatter, useT } from "../i18n/context.jsx";
import { Button } from "../primitives/index.js";
import { Loading } from "../primitives/loading/index.js";
import { NotificationThread } from "../social-panel/notification-context.js";
import { WorkspaceLayout } from "../social-panel/workspace-layout.jsx";
import { ChatComposer } from "./composer/composer.jsx";
import { createChatCompose } from "./composer/compose-state.js";
import { isChatSealBlocked, type ChatSealStatus } from "./composer/seal-status.jsx";
import { ChatThread } from "./thread/thread.jsx";
import { ChatClearConfirm, ChatThreadMenu } from "./conversation-header.jsx";
import type { ChatDeleteScope, ChatMessage, ChatMessageDay } from "./types.js";

const log = logger("solid.chat.peer");
type ChatReason = ChatFailureReason | "limit_reached";
const chatFailureKeys = {
  unavailable: "chat-failure-unavailable", not_found: "chat-failure-not-found", not_a_friend: "chat-failure-not-a-friend",
  blocked: "chat-failure-blocked", invalid_text: "chat-failure-invalid-text", invalid_reaction: "chat-failure-invalid-reaction",
  limit_reached: "chat-failure-limit-reached", stale_thread: "chat-failure-stale-thread", failed: "chat-failure-failed",
} as const satisfies Record<ChatReason, string>;
const safeChatReason = (reason?: string): ChatReason =>
  reason && Object.hasOwn(chatFailureKeys, reason) ? reason as ChatReason : "failed";

export interface PeerChatBinding {
  peer: Pick<Peer, "chat" | "outbox" | "subscribe"> & Partial<Pick<Peer, "key" | "apps" | "capabilities">>;
  snapshot: PeerSnapshot;
}

const PAGE_SIZE = 40;
// the quick strip until hosts pick their own: fire, heart, thumbs up, laughing, crying, sparkles.
const QUICK_REACTIONS = [[0x1f525], [0x2764, 0xfe0f], [0x1f44d], [0x1f602], [0x1f62d], [0x2728]]
  .map(points => ({ key: String.fromCodePoint(...points) }));
const same = (cursor: ChatCursor | undefined, message: StoredChatMessage) =>
  cursor?.at === message.sentAt && cursor.id === message.id;

export function PeerChatThread(props: PeerChatBinding & {
  thread?: ChatThreadView;
  friend?: PersonView;
  onOpenPerson?: () => void;
  children: (body: JSX.Element, composer: JSX.Element, actions?: JSX.Element) => JSX.Element;
}) {
  const t = useT();
  const viewing = useContext(NotificationThread);
  const layout = useContext(WorkspaceLayout);
  const date = useDateFormatter();
  const time = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
  const other = () => props.friend ?? props.thread?.members[0];
  const key = createMemo(() => parsePeerKey(other()?.id ?? ""));
  const seal = () => props.snapshot.chat.sealed.find(entry => entry.peer === other()?.id);
  const group = () => !!props.thread && props.thread.members.length !== 1;
  const isFriend = () => props.snapshot.friends.groups.some(section => section.friends.some(friend => friend.person.id === other()?.id));
  // a restored friend still waiting to confirm: the chat opens and queues, nothing leaves until they do.
  const waitingFriend = () => !isFriend() && !!props.snapshot.waiting?.friends.some(person => person.id === other()?.id);
  // older bridges do not project seal status. opening a direct thread is their fail-closed capability check.
  const [remoteOpen] = createResource(() => {
    const person = key();
    return props.snapshot.chat.sealStatus === "ready" && !props.peer.key && !seal() && !group()
      && (isFriend() || waitingFriend()) && person.ok && person.peer_key;
  }, async person => {
    try {
      log.debug("open-stage", "opening chat");
      const result = await props.peer.chat.open(person);
      if (!result.ok) log.warn("open-refused", "chat open refused", { reason: safeChatReason(result.reason) });
      return result;
    } catch (_cause) {
      log.error("open-failed", "chat open failed");
      return { ok: false, reason: "failed", detail: "" } as const;
    }
  });
  const id = () => {
    const remote = remoteOpen();
    return props.thread?.id ?? (remote?.ok ? remote.value : undefined);
  };
  createEffect(() => {
    const thread = id();
    if (thread && layout?.active?.() !== false && viewing) onCleanup(viewing.view(thread));
  });
  const [revision, refresh] = createSignal(0);
  const [pages, setPages] = createSignal(1);
  const [draft, setDraft] = createSignal("");
  const [sending, setSending] = createSignal(false);
  const [clearTarget, setClearTarget] = createSignal<string>();
  const [clearing, setClearing] = createSignal(false);
  const confirmingClear = () => clearTarget() === id() ? clearTarget() : undefined;
  const [retrying, setRetrying] = createSignal<string>();
  const [error, setError] = createSignal<string>();
  const [errorReason, setErrorReason] = createSignal<ChatReason>();
  const errorSuffix = () => {
    const reason = errorReason();
    return reason ? ` · ${t("chat-failure-reason", { reason: t(chatFailureKeys[reason]) })}` : "";
  };
  const [refused, setRefused] = createSignal(false);
  const sealStatus = (): ChatSealStatus => {
    if (refused() || props.snapshot.chat.sealStatus === "unavailable") return "unavailable";
    if (props.snapshot.chat.sealStatus === "loading") return "checking";
    if (group() || !other()) return "group-unavailable";
    if (waitingFriend() && key().ok) {
      if (props.peer.key || remoteOpen()?.ok) return "confirming";
      return remoteOpen.loading ? "checking" : "unavailable";
    }
    if (!isFriend() || !key().ok) return "not-friends";
    const current = seal();
    if (!props.peer.key && !current) {
      if (remoteOpen()?.ok) return "state-unreported";
      return remoteOpen.loading ? "checking" : "unavailable";
    }
    if (!current || current.state === "waiting_for_device") return "waiting";
    if (current.state === "catching_up") return "catching-up";
    return current.classicalOnly ? "classical" : "ready";
  };
  const blocked = () => isChatSealBlocked(sealStatus());

  let oldest: { thread: string; at: number; id: string } | undefined;
  const [history] = createResource(() => {
    const thread = id();
    return thread ? { thread, pages: pages(), revision: revision() } : false;
  }, async ({ thread, pages }) => {
    try {
      log.debug("history-stage", "reading chat history");
      const query = props.peer.chat.messages(thread);
      const items: StoredChatMessage[] = [];
      const anchor = oldest?.thread === thread ? oldest : undefined;
      let next: ChatCursor | undefined;
      // keep paged-in history when a new message moves the latest page boundary.
      do {
        const page = await query.before(next, PAGE_SIZE);
        items.push(...page.items.filter(item => item.deleted?.scope !== "me"));
        next = page.next;
      } while (next && (items.length < pages * PAGE_SIZE || (anchor &&
        (next.at > anchor.at || (next.at === anchor.at && next.id > anchor.id)))));
      return { thread, items: items.reverse(), next };
    } catch (_cause) {
      log.error("history-failed", "chat history failed");
      return { error: true } as const;
    }
  });
  createEffect(() => {
    const page = history.latest;
    const first = page?.items?.[0];
    if (first && page.thread) oldest = { thread: page.thread, at: first.sentAt, id: first.id };
  });
  const update = () => refresh(value => value + 1);
  onCleanup(props.peer.chat.subscribe(event => { if (event.thread === id()) update(); }));
  // remote peers may only forward a snapshot notification.
  if (!props.peer.key) onCleanup(props.peer.subscribe(update));

  // the names and icons of relaying apps, read once a message is held.
  const [relays] = createResource(() => history.latest?.items?.some(item => item.heldBy?.length) && props.peer.apps, async apps => {
    const listed = await apps.list().catch(() => undefined);
    return new Map(listed?.ok ? listed.value.map(app => [app.id, app]) : []);
  });

  const groups = createMemo(() => {
    const page = history.latest;
    const items = page?.thread === id() ? page?.items ?? [] : [];
    const byId = new Map(items.map(item => [item.id, item]));
    const groups: { date: string; label: string; messages: ChatMessage[] }[] = [];
    const person = other();
    const direct = !group();
    const context = {
      self: props.snapshot.self.id, selfName: props.snapshot.self.name, members: props.thread?.members ?? (person ? [person] : []),
      readBy: direct ? props.thread?.readBy : undefined,
      app: (id: string) => relays.latest?.get(id), timeLabel: (at: number) => time.format(at),
    };
    for (const item of items) {
      const day = new Date(item.sentAt).toISOString().slice(0, 10);
      if (groups.at(-1)?.date !== day) groups.push({ date: day, label: date(day, "day"), messages: [] });
      const message = chatMessage(item, context);
      if (item.contentType === FRIENDSHIP_CONTENT_TYPE) {
        if (!item.deleted && (item.text === "ended" || item.text === "again")) groups.at(-1)!.messages.push({ ...message, notice: item.text });
        continue;
      }
      if (item.deleted) {
        message.deleted = true;
        delete message.readers;
      } else if (message.direction === "own") {
        if (message.readers?.length) message.status = "delivered";
        if (direct && message.status === "delivered") delete message.heldBy;
      }
      if (item.edited) message.edited = item.edited;
      if (item.reply) {
        const parent = byId.get(item.reply.to);
        const deleted = parent?.deleted || item.reply.state === "deleted";
        message.reply = {
          id: item.reply.to,
          state: deleted ? "deleted" : parent ? "held" : "missing",
          ...(parent && !deleted && { text: parent.text,
            sender: parent.author === context.self ? context.selfName : context.members.find(member => member.id === parent.author)?.name }),
        };
      }
      groups.at(-1)!.messages.push(message);
    }
    return groups satisfies ChatMessageDay[];
  });

  const perform = async (action: () => Promise<{ ok: boolean; reason?: string }>, failure: string, disableOnUnavailable = false) => {
    setError(undefined);
    setErrorReason(undefined);
    try {
      const result = await action();
      if (result.ok) return true;
      const reason = safeChatReason(result.reason);
      log.warn("action-refused", "chat action refused", { reason });
      if (disableOnUnavailable && result.reason === "unavailable") setRefused(true);
      else {
        setErrorReason(reason);
        setError(failure);
      }
    } catch (_cause) {
      log.error("action-failed", "chat action failed");
      setErrorReason("failed");
      setError(failure);
    }
    return false;
  };
  const submit = async (action: () => Promise<{ ok: boolean; reason?: string }>, failure: string, disableOnUnavailable = false) => {
    if (blocked() || sending()) return false;
    setSending(true);
    try {
      const ok = await perform(action, failure, disableOnUnavailable);
      if (ok) update();
      return ok;
    } finally {
      setSending(false);
    }
  };
  const compose = createChatCompose({
    draft, setDraft,
    onSend: (text, replyTo) => submit(async () => {
      log.debug("send-stage", "sending chat");
      let thread = id();
      if (!thread) {
        const person = key();
        if (!person.ok) return { ok: false, reason: "unavailable" };
        const opened = await props.peer.chat.open(person.peer_key);
        if (!opened.ok) return opened;
        thread = opened.value;
      }
      return props.peer.chat.send(thread, { text, ...(replyTo && { replyTo }) });
    }, t("chat-send-failed"), true),
    onEdit: (message, text) => {
      const thread = id();
      return thread ? submit(() => props.peer.chat.edit(thread, message.id, text), t("panel-command-failed")) : false;
    },
  });
  const remove = async (message: ChatMessage, scope: ChatDeleteScope) => {
    const thread = id();
    if (!thread) return;
    const chat = props.peer.chat;
    if (await perform(() => scope === "me" ? chat.hide(thread, message.id) : chat.remove(thread, message.id), t("panel-command-failed"))) {
      if (compose.target()?.message.id === message.id) compose.cancel();
      update();
    }
  };
  const clear = async (thread: string) => {
    if (clearing()) return;
    setClearing(true);
    try {
      if (await perform(() => props.peer.chat.clear(thread), t("chat-clear-failed")) && id() === thread) {
        oldest = undefined;
        batch(() => {
          setClearTarget(undefined);
          compose.cancel();
          setPages(1);
          update();
        });
      }
    } finally {
      setClearing(false);
    }
  };
  const read = (messageId: string) => {
    if (viewing && (!viewing.focused() || layout?.active?.() === false)) return;
    const thread = id();
    const message = history.latest?.items?.find(item => item.id === messageId);
    if (thread && history.latest?.thread === thread && message && !same(props.thread?.readUpTo, message)) {
      log.debug("read-stage", "marking chat read");
      void perform(() => props.peer.chat.markRead(thread, { at: message.sentAt, id: message.id }), t("chat-read-failed"));
    }
  };
  const retry = async (message: string) => {
    const outbox = props.peer.outbox;
    if (!outbox || retrying() || blocked()) return;
    setRetrying(message);
    log.debug("retry-stage", "retrying chat");
    try {
      await perform(() => outbox.retry(message), t("chat-retry-failed"));
      update();
    } finally {
      setRetrying(undefined);
    }
  };
  const react = (on: boolean) => (message: string, key: string) => {
    const thread = id();
    const chat = props.peer.chat;
    if (thread && chat.react) {
      log.debug("reaction-stage", "changing reaction");
      void perform(() => chat.react!(thread, message, key, on), t("chat-react-failed")).then(update);
    }
  };
  const body = () => <Show when={!history.latest?.error} fallback={<p role="alert">{t("chat-history-failed")}</p>}>
    <Show when={!id() || history.latest} fallback={<Loading variant="skeleton" rows={5} />}>
      <ChatThread conversationId={id() ?? other()?.id ?? "unavailable"} groups={groups()} self={props.snapshot.self}
        hasOlder={!!history.latest?.next} loadingOlder={history.loading}
        onLoadOlder={() => setPages(value => value + 1)}
        lastReadId={props.thread?.readUpTo?.id} onReadUpTo={read}
        showReaderNames showReactions {...(props.peer.capabilities?.().has("reactions") ?? typeof props.peer.chat.react === "function") &&
          { quickReactions: QUICK_REACTIONS, onReact: react(true), onUnreact: react(false) }}
        actions={{
          ...(!blocked() && !sending() && { onReply: compose.reply, onEdit: compose.edit }),
          onDelete: remove,
          onCopy: message => void globalThis.navigator?.clipboard?.writeText(message.text).catch(() => {}),
        }}
        renderExtras={message => <Show when={props.peer.outbox && message.direction === "own" && message.status === "failed"}>
          <Button variant="ghost" disabled={!!retrying() || blocked()} onClick={() => void retry(message.id)}>
            {t("chat-retry")}
          </Button>
        </Show>} />
    </Show>
  </Show>;
  const composer = () => <ChatComposer draft={draft()} onDraftChange={setDraft} onSend={compose.submit}
    context={compose.context()} onCancelContext={compose.cancel}
    state={sending() ? "sending" : !blocked() && props.snapshot.connection === "offline" ? "offline" : "ready"}
    sealStatus={sealStatus()} maxLength={props.snapshot.limits?.effective.chatText}
    panel={confirmingClear() || error() ? <>
      <Show when={confirmingClear()}>
        {thread => <ChatClearConfirm busy={clearing()} onConfirm={() => void clear(thread())}
          onCancel={() => setClearTarget(undefined)} />}
      </Show>
      <Show when={error()}>
        <p role="alert">{error()}{errorSuffix()}</p>
      </Show>
    </> : undefined} />;
  const actions = <Show when={id()}>{thread => <ChatThreadMenu name={other()?.name ?? ""}
    muted={props.thread?.muted} onOpenPerson={props.onOpenPerson}
    onClear={() => setClearTarget(thread())}
    onMute={() => void perform(() => props.peer.chat.mute(thread(), !props.thread?.muted), t("panel-command-failed"))} />}</Show>;
  return props.children(body(), composer(), actions);
}
