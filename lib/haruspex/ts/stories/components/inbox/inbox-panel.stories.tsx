import { defaultUiTranslator } from "@freqhole/haruspex/i18n";
import { HxInboxPanel, type HxInboxPanelProps } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { statesStory } from "../../_support/states";

type InboxInput = HxInboxPanelProps["input"];

const populated: InboxInput = {
  friends: [
    { id: "friend-sluggo", title: "sluggo", subtitle: "online", kind: "friend", safe: true },
    { id: "friend-aunt-fritzi", title: "aunt fritzi", subtitle: "last seen yesterday", kind: "friend", safe: true },
  ],
  requests: [
    { id: "request-1", rev: 1, title: "friend request from sluggo", subtitle: "music and good company", kind: "friend-request", safe: true, action: "open" },
    { id: "request-2", rev: 3, title: "link a new device", subtitle: "a laptop asked to join your account", kind: "device-link", safe: true, action: "open" },
  ],
  knocks: [
    { id: "knock-1", rev: 2, title: "access request for listening club", subtitle: "from a new device", kind: "knock", safe: true, action: "open" },
  ],
  shares: [
    { id: "share-1", rev: 1, title: "sluggo shared a playlist", subtitle: "late night tapes", kind: "share", safe: true, action: "open" },
    { id: "invite-1", rev: 1, title: "invite to basement tapes", kind: "group-invite", safe: true, action: "open" },
  ],
  profile: [
    { id: "profile-name", title: "nancy", subtitle: "visible to friends", kind: "profile", safe: true },
  ],
};

const meta = {
  title: "Components/Inbox/Inbox panel",
  component: HxInboxPanel,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F7", needs: ["inbox.friendsProjection", "inbox.inlineDecisions", "inbox.appBadge", "inbox.profileProjection"] } },
  args: {
    input: populated,
    onAction: fn(),
  },
  render: args => (
    <main>
      <HxInboxPanel {...args} />
    </main>
  ),
} satisfies Meta<typeof HxInboxPanel>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

const states = {
  friends: { caption: "the friends tab with presence in the subtitle.", args: {} },
  requests: { caption: "incoming friend and device-link requests; each can be opened.", args: { initialTab: "requests" } },
  knocks: { caption: "access requests waiting for an admin decision.", args: { initialTab: "knocks" } },
  shares: { caption: "shared items and group invites.", args: { initialTab: "shares" } },
  profile: { caption: "the profile tab summarising what friends can see.", args: { initialTab: "profile" } },
  empty: { caption: "nothing in any tab yet; each tab shows its empty text.", args: { input: {} } },
  loading: { caption: "the inbox is loading; the selected tab does not show an empty state yet.", args: { input: {}, loading: true } },
  error: { caption: "the inbox could not load; the host's error is announced in place of the tab content.", args: { input: {}, error: defaultUiTranslator("inbox-load-error") } },
  "unknown kind": {
    caption: "an item of an unknown kind is listed as a generic card without actions.",
    args: {
      initialTab: "shares",
      input: { shares: [{ id: "unknown-1", rev: 1, title: "an item from an app this version does not know", subtitle: "update to open it", kind: "calendar-invite", safe: false }] },
    },
  },
  "read only": { caption: "without an action handler the cards show no open buttons.", args: { initialTab: "requests", onAction: undefined } },
} satisfies Record<string, { caption: string; args: Partial<HxInboxPanelProps> }>;

export const States: Story = statesStory(states, (args: HxInboxPanelProps) => <HxInboxPanel {...args} />);
