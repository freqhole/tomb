import { defaultUiTranslator } from "@freqhole/haruspex/i18n";
import { HxLychgateAccountPanel, type HxLychgateAccountPanelProps } from "@freqhole/haruspex/solid/ui/accounts";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { action } from "storybook/actions";
import { fn } from "storybook/test";

type LychgateClient = HxLychgateAccountPanelProps["client"];
type Whoami = Awaited<ReturnType<LychgateClient["transport"]["whoami"]>>;
type GroupSummary = Awaited<ReturnType<LychgateClient["groups"]>>[number];
type GroupMember = Awaited<ReturnType<LychgateClient["members"]>>[number];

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

// a plain LychgateClient implementation returning fixed fixture data; passkey ceremonies are unavailable.
function lychgateClient(whoami: () => Promise<Whoami>, savedGroups: GroupSummary[]): LychgateClient {
  const unavailable = () => Promise.reject(new Error("passkey ceremonies are not available in stories"));
  return {
    transport: {
      registerStart: fn<LychgateClient["transport"]["registerStart"]>(request => {
        action("client.transport.registerStart")(request);
        return unavailable();
      }),
      registerFinish: fn(unavailable),
      loginStart: fn<LychgateClient["transport"]["loginStart"]>(request => {
        action("client.transport.loginStart")(request);
        return unavailable();
      }),
      loginFinish: fn(unavailable),
      whoami: fn(whoami),
    },
    groups: fn(async () => savedGroups),
    members: fn(async () => members),
    createGroup: fn<LychgateClient["createGroup"]>(async name => {
      action("client.createGroup")(name);
      return { id: "7e2c4a6b-8d0f-4b1a-9c3e-5f7a9b1d3e5f", name, color: null, created_at: 1766200000 };
    }),
    changeMember: fn<LychgateClient["changeMember"]>(async (...args) => {
      action("client.changeMember")(...args);
    }),
    logout: fn<LychgateClient["logout"]>(async () => {
      action("client.logout")();
    }),
  };
}

const meta = {
  title: "Components/Accounts/Lychgate account",
  component: HxLychgateAccountPanel,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F12", needs: [] } },
  args: {
    client: lychgateClient(async () => signedIn, groups),
    onError: fn(),
  },
  render: args => (
    <main>
      <HxLychgateAccountPanel {...args} />
    </main>
  ),
} satisfies Meta<typeof HxLychgateAccountPanel>;

export default meta;
type Story = StoryObj<typeof meta>;

export const SignedIn: Story = {
  name: "signed in",
  parameters: { docs: { description: { story: "signed in to the selected lychgate with one group to manage and one membership." } }, haruspex: { flow: "F12", needs: [] } },
};
export const NoGroups: Story = {
  name: "signed in without groups",
  args: { client: lychgateClient(async () => signedIn, []) },
  parameters: { docs: { description: { story: "signed in but not in any groups yet." } }, haruspex: { flow: "F12", needs: [] } },
};
export const SignedOut: Story = {
  name: "signed out",
  args: { client: lychgateClient(async () => signedOut, []) },
  parameters: { docs: { description: { story: "no session on this lychgate, so the sign-in form is shown." } }, haruspex: { flow: "F12", needs: [] } },
};
export const OpenSignup: Story = {
  name: "signed out with open signup",
  args: { client: lychgateClient(async () => signedOut, []), requireInvite: false },
  parameters: { docs: { description: { story: "the lychgate allows accounts without an invite code." } }, haruspex: { flow: "F12", needs: [] } },
};
export const Loading: Story = {
  name: "loading",
  args: { client: lychgateClient(() => new Promise<Whoami>(() => {}), []) },
  parameters: { docs: { description: { story: "the account is still being checked; controls are disabled." } }, haruspex: { flow: "F12", needs: [] } },
};
export const Failed: Story = {
  name: "error",
  args: { client: lychgateClient(() => Promise.reject(new Error(defaultUiTranslator("lychgate-connection-failed"))), []) },
  parameters: { docs: { description: { story: "the lychgate could not be reached; the error is shown above the sign-in form." } }, haruspex: { flow: "F12", needs: [] } },
};
