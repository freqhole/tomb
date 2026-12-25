import type { ComponentProps, JSX } from "solid-js";
import type { Peer, PeerResult, PeerSnapshot } from "../../../peer/api.js";
import type { RemotePeer } from "../../../peer/remote.js";
import type { MessageKey } from "../../../i18n/generated.js";
import { InlineChat, type InlineChatData } from "../chat/inline/chat-inline.jsx";
import { ChatConversationList } from "../chat/tab/conversation-list.jsx";
import type { AppDirectory } from "../apps/app-directory.js";
import type { ConnectedApps } from "../consent/app-consent.jsx";
import type { SecurityDevicesSectionProps } from "../devices/security-devices.jsx";
import type { PeopleRows } from "../friends/people-rows.js";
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
  panel: SocialPanelConfig & ComponentProps<typeof SettingsTab>["panel"] & { peer: Peer | RemotePeer };
  snapshot: PeerSnapshot;
  friends: ComponentProps<typeof FriendsTab>;
  profile: () => JSX.Element;
  conversations: JSX.Element;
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

function peopleView(config: SocialPanelConfig, render: (rows?: PeopleRows) => JSX.Element) {
  return isInline(config) ? <InlineChat data={config.inlineChat}>{render}</InlineChat> : render();
}

export function panelUnreadMessages(config: SocialPanelConfig) {
  if (config.chat === "off") return 0;
  if (config.unreadMessages !== undefined) return config.unreadMessages;
  if (!isInline(config)) return 0;
  return (["direct", "group"] as const).reduce((total, kind) =>
    Object.values(config.inlineChat?.[kind] ?? {}).reduce((sum, row) => sum + (row.unread ?? 0), total), 0);
}

export const panelTabs = [
  {
    id: "friends",
    label: "friends-list-title",
    // unread chats only land here when there is no chats tab to carry them.
    badge: (snapshot, config) => config.chat === "tab" ? 0 : snapshot.unreadMessages,
    component: props => peopleView(props.panel, rows => <FriendsTab {...props.friends} rows={rows} />),
    enabled: () => true,
  },
  {
    id: "conversations",
    label: "chat-conversations",
    badge: snapshot => snapshot.unreadMessages,
    component: props => props.conversations ?? <ChatConversationList conversations={[]} onOpen={() => {}} />,
    enabled: config => config.chat === "tab",
  },
  {
    id: "groups",
    label: "friends-view-groups",
    badge: () => 0,
    component: props => {
      const { peer } = props.panel;
      return "groups" in peer
        ? peopleView(props.panel, rows => <GroupsTab snapshot={props.snapshot.groups} friends={props.snapshot.friends}
          groups={peer.groups} rows={rows} selectedId={props.friends.selectedGroupId} limits={props.snapshot.limits}
          onSelectedIdChange={props.friends.onSelectedGroupChange} />)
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
    component: props => <SettingsTab view={props.snapshot} panel={props.panel} profile={props.profile} update={patch => { void props.run(() => props.panel.peer.settings.update(patch)); }} />,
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
