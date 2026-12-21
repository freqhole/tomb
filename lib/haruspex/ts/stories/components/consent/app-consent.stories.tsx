import { AppConsent, ConnectedApps, type ConnectedAppView, type ConsentRequestView } from "@freqhole/haruspex/solid/ui";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { people } from "../../_data/cast";
import { Pane, Stage } from "../../_stage/stage";

const request: ConsentRequestView = {
  id: "record-club-player", app: "record club player", reason: "show your saved records and let you update the list from the player.",
  read: ["saved records"], write: ["saved records"], expires: "dec 28, 2026", status: "pending",
};

const meta = {
  title: "Components/Consent/App consent and connections",
  component: AppConsent,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F8", previewOnly: true, needs: ["peer.appConsent"], milestone: "M5" } },
  args: { request, apps: [], onDecision: fn(), onRevoke: fn() },
  render: args => {
    const [status, setStatus] = createSignal<ConsentRequestView["status"]>();
    const [apps, setApps] = createSignal<readonly ConnectedAppView[]>(args.apps);
    return (
      <Stage ariaLabel="app consent and connected apps">
        <Pane cast="nancy" name={`${people.nancy.name} · app consent`}>
          <AppConsent request={{ ...args.request, status: status() ?? args.request.status }} onDecision={decision => {
            args.onDecision(decision);
            setStatus(decision);
            if (decision !== "declined") setApps(list => [
              ...list.filter(app => app.id !== args.request.id),
              { ...args.request, write: decision === "read-only" ? [] : args.request.write },
            ]);
          }} />
        </Pane>
        <Pane cast="nancy" name={`${people.nancy.name} · connected apps`}>
          <ConnectedApps apps={apps()} onRevoke={id => {
            args.onRevoke(id);
            setApps(list => list.filter(app => app.id !== id));
          }} />
        </Pane>
      </Stage>
    );
  },
} satisfies Meta<Parameters<typeof AppConsent>[0] & Parameters<typeof ConnectedApps>[0]>;

export default meta;
type Story = StoryObj<typeof meta>;

export const RequestAndRevoke: Story = {};
export const ReadOnlyRequest: Story = { args: { request: { ...request, write: [] } } };
export const Expired: Story = { args: { request: { ...request, status: "expired" } } };
export const Granted: Story = { args: { request: { ...request, status: "granted" }, apps: [request] } };
export const ReadOnly: Story = { args: { request: { ...request, status: "read-only" }, apps: [{ ...request, write: [] }] } };
export const Declined: Story = { args: { request: { ...request, status: "declined" } } };
