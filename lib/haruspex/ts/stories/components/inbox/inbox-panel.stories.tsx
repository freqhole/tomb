import { defaultUiTranslator } from "@freqhole/haruspex/i18n";
import { HxInboxPanel, type HxInboxPanelProps } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";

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
  parameters: { haruspex: { flow: "F7", needs: [] } },
  args: {
    input: populated,
    translate: defaultUiTranslator,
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

export const Empty: Story = {
  name: "empty",
  args: { input: {} },
  parameters: { docs: { description: { story: "nothing in any tab yet; each tab shows its empty text." } }, haruspex: { flow: "F7", needs: [] } },
};
export const Loading: Story = {
  name: "loading",
  args: { input: {}, loading: true },
  parameters: { docs: { description: { story: "the inbox is loading; the selected tab does not show an empty state yet." } } },
};
export const Error: Story = {
  name: "error",
  args: { input: {}, error: defaultUiTranslator("inbox-load-error") },
  parameters: { docs: { description: { story: "the inbox could not load; the host's error is announced in place of the tab content." } } },
};
export const Friends: Story = {
  name: "friends",
  parameters: { docs: { description: { story: "the friends tab with presence in the subtitle." } }, haruspex: { flow: "F7", needs: ["inbox.friendsProjection"] } },
};
export const Requests: Story = {
  name: "requests",
  args: { initialTab: "requests" },
  parameters: { docs: { description: { story: "incoming friend and device-link requests; each can be opened." } }, haruspex: { flow: "F7", needs: ["inbox.inlineDecisions"] } },
};
export const Knocks: Story = {
  name: "knocks",
  args: { initialTab: "knocks" },
  parameters: { docs: { description: { story: "access requests waiting for an admin decision." } }, haruspex: { flow: "F7", needs: ["inbox.inlineDecisions"] } },
};
export const Shares: Story = {
  name: "shares",
  args: { initialTab: "shares" },
  parameters: { docs: { description: { story: "shared items and group invites." } }, haruspex: { flow: "F7", needs: ["inbox.appBadge"] } },
};
export const UnknownKind: Story = {
  name: "unknown kind",
  args: {
    initialTab: "shares",
    input: { shares: [{ id: "unknown-1", rev: 1, title: "an item from an app this version does not know", subtitle: "update to open it", kind: "calendar-invite", safe: false }] },
  },
  parameters: { docs: { description: { story: "an item of an unknown kind is listed as a generic card without actions." } }, haruspex: { flow: "F7", needs: ["inbox.appBadge"] } },
};
export const ReadOnly: Story = {
  name: "read only",
  args: { initialTab: "requests", onAction: undefined },
  parameters: { docs: { description: { story: "without an action handler the cards show no open buttons." } }, haruspex: { flow: "F7", needs: [] } },
};
export const Profile: Story = {
  name: "profile",
  args: { initialTab: "profile" },
  parameters: { docs: { description: { story: "the profile tab summarising what friends can see." } }, haruspex: { flow: "F7", needs: ["inbox.profileProjection"] } },
};
