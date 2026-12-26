import { createSignal, Show, type ComponentProps, type JSX } from "solid-js";
import { chatConversation } from "../../../panel/view-models/chat.js";
import type { FriendView } from "../../../panel/view-models/friend-list.js";
import type { LocalPeer, Peer, PeerResult, PeerSnapshot } from "../../../peer/api.js";
import type { RemotePeer } from "../../../peer/remote.js";
import type { MessageKey } from "../../../i18n/generated.js";
import { InlineChat, type InlineChatData } from "../chat/inline/chat-inline.jsx";
import { PeerChatThread } from "../chat/peer-chat.jsx";
import { ChatConversationList } from "../chat/tab/conversation-list.jsx";
import { ChatConversationView } from "../chat/tab/conversation-view.jsx";
import type { AppDirectory } from "../apps/app-directory.js";
import type { ConnectedApps } from "../consent/app-consent.jsx";
import type { SecurityDevicesSectionProps } from "../devices/security-devices.jsx";
import type { PeopleRows } from "../friends/people-rows.js";
import { FriendsMixed } from "../friends/friends-mixed.jsx";
import type { ShareListProps } from "../inbox/share-list.jsx";
import type { IconName } from "../primitives/index.js";
import { FriendsTab } from "./friends-tab.jsx";
import { GroupsTab } from "./groups-tab.jsx";
import { InboxTab } from "./inbox-tab.jsx";
import { SettingsTab } from "./settings-tab.jsx";

export interface SocialPanelConfig {
  chat?: "inline" | "tab" | "off";
  groups?: "mixed" | "tab";
  /** app-owned data and previews not supplied by the peer snapshot. */
  unreadMessages?: number;
  /** host-owned thread and row data used only in inline mode. */
  inlineChat?: InlineChatData;
  /**
   * the chats tab content. pass a function to have the panel create it once inside its profile context, so
   * people refs in the host's chats open the friend detail like the rest of the panel.
   */
  conversations?: JSX.Element | (() => JSX.Element);
  /** tab chat mode: a friend row's "start conversation" switches to the chats tab and asks the host to open this thread. */
  onStartConversation?: (personId: string) => void;
  devices?: JSX.Element;
  apps?: ComponentProps<typeof ConnectedApps>;
  /**
   * more apps a friend uses that the host knows of; the panel already shows the app namespaces a
   * friend shares on their profile and marks the ones this person uses too.
   */
  friendApps?: (personId: string) => readonly string[] | undefined;
  shares?: ShareListProps;
  /**
   * the apps the host knows about: profiles show them as rows that open the app's detail, where
   * people ask for access and admins manage the app. requests to apps this person administers
   * also arrive under notifications.
   */
  appDirectory?: AppDirectory;
}

interface TabContext {
  panel: SocialPanelConfig & ComponentProps<typeof SettingsTab>["panel"] & { peer: (Peer | RemotePeer) & Partial<Pick<LocalPeer, "backup">> };
  snapshot: PeerSnapshot;
  friends: ComponentProps<typeof FriendsTab>;
  profile: () => JSX.Element;
  conversations: JSX.Element;
  conversation?: { id: string; friend?: FriendView };
  onConversation: (selection?: TabContext["conversation"]) => void;
  friend: (id: string) => FriendView | undefined;
  run: (command: () => Promise<PeerResult>) => Promise<boolean>;
}

interface BadgeSnapshot extends Pick<PeerSnapshot, "requests" | "groups"> {
  unreadMessages: number;
  unreadShares: number;
  appKnocks: number;
  protection?: SecurityDevicesSectionProps["protection"];
}

const requests = ["accept", "decline", "block"] as const;
const invitations = (snapshot: BadgeSnapshot) => snapshot.groups.invites.length;
const isInline = (config: SocialPanelConfig) => (config.chat ?? "inline") === "inline";

function peopleView(props: TabContext, render: (rows?: PeopleRows) => JSX.Element) {
  return isInline(props.panel) ? <InlineChat data={props.panel.inlineChat} live={props.panel.inlineChat ? undefined : {
    get peer() { return props.panel.peer; }, get snapshot() { return props.snapshot; },
  }}>{render}</InlineChat> : render();
}

export function panelUnreadMessages(config: SocialPanelConfig, count: number) {
  if (config.chat === "off") return 0;
  if (config.unreadMessages !== undefined) return config.unreadMessages;
  if (!isInline(config) || !config.inlineChat) return count;
  return (["direct", "group"] as const).reduce((total, kind) =>
    Object.values(config.inlineChat?.[kind] ?? {}).reduce((sum, row) => sum + (row.unread ?? 0), total), 0);
}

function PeerConversations(props: TabContext) {
  const [picking, setPicking] = createSignal(false);
  let root: HTMLDivElement | undefined;
  const pick = (open: boolean) => {
    setPicking(open);
    queueMicrotask(() => root?.querySelector<HTMLElement>(open
      ? 'input[type="search"]' : '[data-search-action] button, [data-hxp="empty-state"] button')?.focus());
  };
  const threads = () => props.snapshot.chat.threads;
  const presence = (id: string) => props.friend(id)?.presence;
  const select = (selection?: TabContext["conversation"]) => {
    props.onConversation(selection);
    queueMicrotask(() => root?.querySelector<HTMLElement>(selection
      ? ".hx-chat-view [data-back]" : '[data-search-action] button, [data-hxp="empty-state"] button')?.focus());
  };
  return <div ref={element => { root = element; }}><Show when={props.conversation} keyed fallback={
    <ChatConversationList conversations={threads().map(thread => chatConversation(thread, presence))}
      onOpen={id => select({ id })} onNew={() => pick(true)}
      picker={{ get active() { return picking(); }, onCancel: () => pick(false), render: query =>
        <FriendsMixed model={props.snapshot.friends} query={query} onOpen={id => {
          const friend = props.friend(id);
          if (friend) { setPicking(false); select({ id, friend }); }
        }} />
      }} />
  }>{selection => {
    const friend = () => selection.friend && props.friend(selection.id);
    const thread = () => threads().find(thread => selection.friend
      ? thread.members.length === 1 && thread.members[0].id === selection.id : thread.id === selection.id);
    const conversation = () => {
      const current = thread();
      if (current) return chatConversation(current, presence);
      const person = friend() ?? selection.friend;
      if (person) return { ...person.person, kind: "direct" as const, presence: person.presence };
    };
    return <Show when={conversation()}>
      {view => <PeerChatThread peer={props.panel.peer} snapshot={props.snapshot} thread={thread()} friend={friend()?.person ?? selection.friend?.person}>
        {(body, composer) => <ChatConversationView conversation={view()} composer={composer} onBack={() => select()}>
          {body}
        </ChatConversationView>}
      </PeerChatThread>}
    </Show>;
  }}</Show></div>;
}

export const panelTabs = [
  {
    id: "friends",
    label: "friends-list-title",
    // unread chats only land here when there is no chats tab to carry them.
    badge: (snapshot, config) => config.chat === "tab" ? 0 : snapshot.unreadMessages,
    component: props => peopleView(props, rows => <FriendsTab {...props.friends} rows={rows} />),
    enabled: () => true,
  },
  {
    id: "conversations",
    label: "chat-conversations",
    badge: snapshot => snapshot.unreadMessages,
    component: props => props.conversations ?? <PeerConversations {...props} />,
    enabled: config => config.chat === "tab",
  },
  {
    id: "groups",
    label: "friends-view-groups",
    badge: () => 0,
    component: props => {
      const { peer } = props.panel;
      return "groups" in peer
        ? peopleView(props, rows => <GroupsTab snapshot={props.snapshot.groups} friends={props.snapshot.friends}
          groups={peer.groups} rows={rows} selectedId={props.friends.selectedGroupId} limits={props.snapshot.limits}
          onSelectedIdChange={props.friends.onSelectedGroupChange} showChatUnavailable={props.friends.groupChatUnavailable}
          canOpenChat={props.friends.canOpenGroupChat}
          onOpenChat={group => rows?.openGroup(group, () => props.friends.onSelectedGroupChange(group.id))} />)
        : undefined;
    },
    enabled: config => config.groups === "tab",
  },
  {
    id: "inbox",
    label: "panel-inbox",
    icon: "bell",
    badge: snapshot => snapshot.requests.pendingCount + snapshot.unreadShares + invitations(snapshot) + snapshot.appKnocks,
    component: props => <InboxTab snapshot={props.snapshot} shares={props.panel.shares} apps={props.panel.appDirectory}
      groups={"groups" in props.panel.peer ? props.panel.peer.groups : undefined} actions={requests}
      onAction={props.friends.busy ? undefined : (action, id) => { void props.run(() => props.panel.peer.respondToRequest(id, action)); }} />,
    enabled: () => true,
  },
  {
    id: "settings",
    label: "settings-title",
    icon: "cog",
    badge: snapshot => snapshot.protection
      ? Number(!snapshot.protection.hasSecondDevice) + Number(!snapshot.protection.hasSecurityKey) : 0,
    component: props => <SettingsTab view={props.snapshot} panel={props.panel} profile={props.profile}
      backup={props.panel.peer.backup}
      update={patch => { void props.run(() => props.panel.peer.settings.update(patch)); }} />,
    enabled: () => true,
  },
] as const satisfies readonly {
  id: string;
  label: MessageKey;
  // replaces the label when the panel is narrow.
  icon?: IconName;
  badge: (snapshot: BadgeSnapshot, config: SocialPanelConfig) => number;
  component: (props: TabContext) => JSX.Element;
  enabled: (config: SocialPanelConfig) => boolean;
}[];
