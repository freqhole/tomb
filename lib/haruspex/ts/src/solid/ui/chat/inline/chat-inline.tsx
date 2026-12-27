import { createEffect, createMemo, createSignal, on, Show, useContext, type JSX } from "solid-js";
import type { FriendView } from "../../../../panel/view-models/friend-list.js";
import type { PeopleRows } from "../../friends/people-rows.js";
import type { GroupListItem } from "../../groups/group-access.jsx";
import { useDateFormatter, useT } from "../../i18n/context.jsx";
import { Screen } from "../../patterns/screen/index.jsx";
import { PersonProfileRef } from "../../people/person-profile-ref.jsx";
import { PresenceDot } from "../../people/presence-dot.jsx";
import { BadgeCount, Button, Text } from "../../primitives/index.js";
import { WorkspaceDetail, WorkspaceLayout } from "../../social-panel/workspace-layout.jsx";
import { ChatComposer, type ChatComposerProps } from "../composer/composer.jsx";
import { PeerChatThread, type PeerChatBinding } from "../peer-chat.jsx";
import { ChatThread, type ChatThreadProps } from "../thread/thread.jsx";
import type { ChatConversation } from "../types.js";

type InlineConversation = Pick<ChatConversation, "lastMessage" | "lastActivityAt" | "unread"> & {
  thread?: ChatThreadProps;
  composer?: ChatComposerProps;
  blocked?: boolean;
};

/** host-owned previews and threads, keyed separately by friend ID and group ID. */
export interface InlineChatData {
  direct?: Readonly<Record<string, InlineConversation>>;
  group?: Readonly<Record<string, InlineConversation>>;
}

type Target =
  | {
      kind: "direct";
      friend: () => FriendView | undefined;
      profile: () => void;
      groups: () => readonly string[] | undefined;
    }
  | { kind: "group"; group: GroupListItem; detail: () => void };

export function InlineChat(props: {
  data?: InlineChatData;
  live?: PeerChatBinding;
  children: (rows: PeopleRows) => JSX.Element;
}) {
  const t = useT();
  const date = useDateFormatter();
  const layout = useContext(WorkspaceLayout);
  const [target, setTarget] = createSignal<Target>();
  let returnFocus: HTMLElement | undefined;
  let people: HTMLDivElement | undefined;
  let screen: HTMLDivElement | undefined;
  const direct = createMemo(() => new Map(props.live?.snapshot.chat.threads.flatMap(thread =>
    thread.members.length === 1 ? [[thread.members[0].id, thread] as const] : []) ?? []));
  const preview = (kind: Target["kind"], id: string) => props.data?.[kind]?.[id];
  const activity = (kind: Target["kind"], id: string) =>
    preview(kind, id)?.lastActivityAt ?? (kind === "direct" ? direct().get(id)?.lastActivityAt : undefined);
  const open = (next: Target) => {
    const active = document.activeElement;
    returnFocus = active instanceof HTMLElement ? active : undefined;
    setTarget(next);
  };
  const back = () => {
    setTarget(undefined);
    const focus = returnFocus?.isConnected
      ? returnFocus
      : people?.querySelector<HTMLElement>('[data-row-trigger][aria-current="true"]');
    focus?.focus({ preventScroll: true });
  };
  const friend = () => {
    const current = target();
    return current?.kind === "direct" ? current.friend() : undefined;
  };
  const active = createMemo(() => Boolean(target()?.kind === "group" || friend()));
  createEffect(on(active, visible => {
    if (visible && !layout?.wide()) queueMicrotask(() => screen?.querySelector<HTMLElement>("[data-back]")?.focus({ preventScroll: true }));
    if (!visible && target()) back();
  }));

  const rows: PeopleRows = {
    activity,
    metadata(kind, id) {
      const thread = () => kind === "direct" ? direct().get(id) : undefined;
      const unread = () => preview(kind, id)?.unread ?? thread()?.unread ?? 0;
      return {
        get preview() {
          return preview(kind, id)?.lastMessage ?? thread()?.lastMessage?.text;
        },
        get time() {
          const at = activity(kind, id);
          const label = at === undefined ? "" : date(at);
          return label && at !== undefined ? (
            <time dateTime={new Date(at).toISOString()}>{label}</time>
          ) : undefined;
        },
        get badge() {
          return (
            <><Show when={thread()?.muted}><span>{t("chat-muted")}</span></Show>{unread() > 0 && (
              <span class="hx-chat-inline__badge">
                <BadgeCount
                  count={unread()}
                  offset="none"
                  label={t("chat-conversations-unread", { count: unread() })}
                >
                  {null}
                </BadgeCount>
              </span>
            )}</>
          );
        },
      };
    },
    openFriend: (friend, profile, groups) => open({ kind: "direct", friend, profile, groups }),
    openGroup: (group, detail) => props.live ? detail() : open({ kind: "group", group, detail }),
    closeThread: () => setTarget(undefined),
  };

  return (
    <>
      <div
        ref={(element) => {
          people = element;
        }}
        hidden={active() && !layout?.wide()}
      >
        {props.children(rows)}
      </div>
      <div
        ref={(element) => {
          screen = element;
        }}
        class={layout ? "hx-workspace__inline-screen" : undefined}
        hidden={!active()}
      >
        <Show when={target()} keyed>
          {(current) => {
            const id = () =>
              current.kind === "group" ? current.group.id : current.friend()?.person.id;
            const conversation = () => {
              const key = id();
              return key ? props.data?.[current.kind]?.[key] : undefined;
            };
            const title = () =>
              current.kind === "group" ? (
                current.group.name
              ) : (
                <Show when={friend()}>
                  {(person) => {
                    const name = () => person().alias || person().person.name;
                    const presence = () => person().presence;
                    return (
                      <>
                        <PersonProfileRef
                          person={person().person}
                          name={name()}
                          presence={presence()}
                          groups={current.groups()}
                          onOpenPerson={() => {
                            setTarget(undefined);
                            current.profile();
                          }}
                          avatar={
                            <PresenceDot
                              presence={presence()}
                              classes={{ label: "hx-avatar-status__text" }}
                            />
                          }
                        />
                        <span class="hx-avatar-status__text">
                          {t(`people-presence-${presence()}`)}
                        </span>
                      </>
                    );
                  }}
                </Show>
              );
            const render = (body: JSX.Element, composer: JSX.Element, actions?: JSX.Element) => (
              <WorkspaceDetail><Screen
                class={`hx-chat-inline hx-chat-inline--${current.kind}`}
                title={title()}
                onBack={back}
                backLabel={t("chat-inline-back")}
                actions={
                  <>{actions}{current.kind === "group" && (
                    <Button
                      variant="ghost"
                      onClick={() => {
                        setTarget(undefined);
                        current.detail();
                      }}
                    >
                      {t("groups-detail")}
                    </Button>
                  )}</>
                }
                stickyBottom={composer}
              >
                {body}
              </Screen></WorkspaceDetail>
            );
            if (current.kind === "direct" && props.live) {
              return <PeerChatThread peer={props.live!.peer} snapshot={props.live!.snapshot}
                friend={friend()?.person} thread={direct().get(id() ?? "")} onOpenPerson={() => {
                  setTarget(undefined);
                  current.profile();
                }}>{render}</PeerChatThread>;
            }
            return render(
                <Show
                  when={conversation()?.thread}
                  fallback={
                    <ChatThread
                      conversationId={`${current.kind}:${id()}`}
                      groups={[]}
                      hasOlder={false}
                      loadingOlder={false}
                      onLoadOlder={() => {}}
                    />
                  }
                >
                  {(thread) => <ChatThread {...thread()} />}
                </Show>,
                <Show
                    when={!conversation()?.blocked}
                    fallback={<Text as="p">{t("chat-inline-blocked")}</Text>}
                  >
                    <Show when={conversation()?.composer}>
                      {(composer) => <ChatComposer {...composer()} />}
                    </Show>
                </Show>,
            );
          }}
        </Show>
      </div>
    </>
  );
}
