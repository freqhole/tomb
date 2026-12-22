import { MembershipCredential, useT } from "@freqhole/haruspex/solid/ui";
import { createSignal, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { credential } from "./fixtures";

const meta = {
  title: "Components/Federation/Membership credential",
  component: MembershipCredential,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F20", previewOnly: true, needs: ["peer.groupMembershipCredentials"], milestone: "FED1" } },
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
export const Valid: Story = {};
export const ExpiringSoon: Story = { args: { model: { ...credential, status: "expiring" } } };
export const Expired: Story = { args: { model: { ...credential, status: "expired" } } };
export const Revoked: Story = { args: { model: { ...credential, status: "revoked" } } };
export const DoesNotLapse: Story = { args: { model: { ...credential, expires: undefined, lifetime: { kind: "never" } } } };
export const ExpiresAfterDaysAway: Story = { args: { model: { ...credential, lifetime: { kind: "inactive", days: 90 } } } };
