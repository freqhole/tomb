import { defaultUiTranslator } from "@freqhole/haruspex/i18n";
import { HxHubAccountPanel, type HxHubAccountPanelProps } from "@freqhole/haruspex/solid/ui/accounts";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { action } from "storybook/actions";
import { fn } from "storybook/test";

type HubClient = HxHubAccountPanelProps["client"];
type Whoami = Awaited<ReturnType<HubClient["transport"]["whoami"]>>;
type GroupSummary = Awaited<ReturnType<HubClient["groups"]>>[number];
type GroupMember = Awaited<ReturnType<HubClient["members"]>>[number];

const signedIn: Whoami = { authenticated: true, userId: "0b6f2c1e-8d4a-4f3b-9c2e-5a7d1e3f6b90", username: "nancy" };
const signedOut: Whoami = { authenticated: false };

const groups: GroupSummary[] = [
  { id: "3c9e7a10-2b4d-4e6f-8a1c-9d0b2e4f6a81", name: "listening club", color: null, created_at: 1766000000, is_admin: true },
  { id: "5d1f3b2a-6c8e-4a0b-9d2f-1e3a5c7b9d02", name: "basement tapes", color: null, created_at: 1766100000, is_admin: false },
];
const members: GroupMember[] = [
  { identity_id: "0b6f2c1e-8d4a-4f3b-9c2e-5a7d1e3f6b90", username: "nancy", is_admin: true },
  { identity_id: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d", username: "sluggo", is_admin: false },
];

// a plain HubClient implementation returning fixed fixture data; passkey ceremonies are unavailable.
function hubClient(whoami: () => Promise<Whoami>, savedGroups: GroupSummary[]): HubClient {
  const unavailable = () => Promise.reject(new Error("passkey ceremonies are not available in stories"));
  return {
    transport: {
      registerStart: fn<HubClient["transport"]["registerStart"]>(request => {
        action("client.transport.registerStart")(request);
        return unavailable();
      }),
      registerFinish: fn(unavailable),
      loginStart: fn<HubClient["transport"]["loginStart"]>(request => {
        action("client.transport.loginStart")(request);
        return unavailable();
      }),
      loginFinish: fn(unavailable),
      whoami: fn(whoami),
    },
    groups: fn(async () => savedGroups),
    members: fn(async () => members),
    createGroup: fn<HubClient["createGroup"]>(async name => {
      action("client.createGroup")(name);
      return { id: "7e2c4a6b-8d0f-4b1a-9c3e-5f7a9b1d3e5f", name, color: null, created_at: 1766200000 };
    }),
    changeMember: fn<HubClient["changeMember"]>(async (...args) => {
      action("client.changeMember")(...args);
    }),
    logout: fn<HubClient["logout"]>(async () => {
      action("client.logout")();
    }),
  };
}

const meta = {
  title: "Components/Accounts/Hub account",
  component: HxHubAccountPanel,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F12", needs: [] } },
  args: {
    client: hubClient(async () => signedIn, groups),
    translate: defaultUiTranslator,
    onError: fn(),
  },
  render: args => (
    <main>
      <HxHubAccountPanel {...args} />
    </main>
  ),
} satisfies Meta<typeof HxHubAccountPanel>;

export default meta;
type Story = StoryObj<typeof meta>;

export const SignedIn: Story = {
  name: "signed in",
  parameters: { docs: { description: { story: "signed in to the selected hub with one group to manage and one membership." } }, haruspex: { flow: "F12", needs: [] } },
};
export const NoGroups: Story = {
  name: "signed in without groups",
  args: { client: hubClient(async () => signedIn, []) },
  parameters: { docs: { description: { story: "signed in but not in any groups yet." } }, haruspex: { flow: "F12", needs: [] } },
};
export const SignedOut: Story = {
  name: "signed out",
  args: { client: hubClient(async () => signedOut, []) },
  parameters: { docs: { description: { story: "no session on this hub, so the sign-in form is shown." } }, haruspex: { flow: "F12", needs: [] } },
};
export const OpenSignup: Story = {
  name: "signed out with open signup",
  args: { client: hubClient(async () => signedOut, []), requireInvite: false },
  parameters: { docs: { description: { story: "the hub allows accounts without an invite code." } }, haruspex: { flow: "F12", needs: [] } },
};
export const Loading: Story = {
  name: "loading",
  args: { client: hubClient(() => new Promise<Whoami>(() => {}), []) },
  parameters: { docs: { description: { story: "the account is still being checked; controls are disabled." } }, haruspex: { flow: "F12", needs: [] } },
};
export const Failed: Story = {
  name: "error",
  args: { client: hubClient(() => Promise.reject(new Error(defaultUiTranslator("hub-connection-failed"))), []) },
  parameters: { docs: { description: { story: "the hub could not be reached; the error is shown above the sign-in form." } }, haruspex: { flow: "F12", needs: [] } },
};
