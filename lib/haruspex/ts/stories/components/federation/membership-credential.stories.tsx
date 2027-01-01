import { MembershipCredential, useT } from "@freqhole/haruspex/solid/ui";
import { createSignal, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { statesStory } from "../../_support/states";
import { credential } from "./fixtures";

type MembershipCredentialProps = Parameters<typeof MembershipCredential>[0];

const meta = {
  title: "Components/Federation/Membership credential",
  component: MembershipCredential,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F20", needs: ["peer.groupMembershipCredentials"] } },
  args: { model: credential, onRenew: fn() },
  render: args => {
    const t = useT();
    const [requested, setRequested] = createSignal(false);
    return <>
      <MembershipCredential model={args.model} onRenew={() => { args.onRenew(); setRequested(true); }} />
      <Show when={requested()}><p role="status">{t("instances-scenario-renewal")}</p></Show>
    </>;
  },
} satisfies Meta<typeof MembershipCredential>;

export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = {};

const states = {
  valid: { caption: "a valid credential with its issuer and expiry.", args: {} },
  "expiring soon": { caption: "the credential expires soon and can be renewed.", args: { model: { ...credential, status: "expiring" } } },
  expired: { caption: "the credential expired; renew it to keep access.", args: { model: { ...credential, status: "expired" } } },
  revoked: { caption: "the issuer revoked the credential.", args: { model: { ...credential, status: "revoked" } } },
  "does not lapse": { caption: "a credential without an expiry.", args: { model: { ...credential, expires: undefined, lifetime: { kind: "never" } } } },
  "expires after days away": { caption: "the credential lapses after days without use.", args: { model: { ...credential, lifetime: { kind: "inactive", days: 90 } } } },
} satisfies Record<string, { caption: string; args: Partial<MembershipCredentialProps> }>;

export const States: Story = statesStory(states, (args: MembershipCredentialProps) => <MembershipCredential {...args} />);
