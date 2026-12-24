import { AppConsent, ConnectedApps } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { people } from "../../_data/cast";
import { Pane, Stage } from "../../_stage/stage";
import { appConsentRequest, createAppConsentExample } from "../../_stage/app-consent-example";

const meta = {
  title: "Components/Consent/App consent and connections",
  component: AppConsent,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F8", previewOnly: true, needs: ["peer.appConsent"] } },
  args: { request: appConsentRequest, apps: [], onDecision: fn(), onRevoke: fn() },
  render: args => {
    const example = createAppConsentExample(() => args.request, args.apps, args.onDecision, args.onRevoke);
    return (
      <Stage ariaLabel="app consent and connected apps">
        <Pane cast="nancy" name={`${people.nancy.name} · app consent`}>
          <AppConsent request={example.request()} onDecision={example.decide} />
        </Pane>
        <Pane cast="nancy" name={`${people.nancy.name} · connected apps`}>
          <ConnectedApps apps={example.apps()} onRevoke={example.revoke} />
        </Pane>
      </Stage>
    );
  },
} satisfies Meta<Parameters<typeof AppConsent>[0] & Parameters<typeof ConnectedApps>[0]>;

export default meta;
type Story = StoryObj<typeof meta>;

export const RequestAndRevoke: Story = {};
export const ReadOnlyRequest: Story = { args: { request: { ...appConsentRequest, write: [] } } };
export const Expired: Story = { args: { request: { ...appConsentRequest, status: "expired" } } };
export const Granted: Story = { args: { request: { ...appConsentRequest, status: "granted" }, apps: [appConsentRequest] } };
export const ReadOnly: Story = { args: { request: { ...appConsentRequest, status: "read-only" }, apps: [{ ...appConsentRequest, write: [] }] } };
export const Declined: Story = { args: { request: { ...appConsentRequest, status: "declined" } } };
