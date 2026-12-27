import { AppConsent, ConnectedApps, UiI18nProvider, useT } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { people } from "../../_data/cast";
import { storyTranslator } from "../../_support/pseudo";
import { Pane, Stage } from "../../_stage/stage";
import { appConsentRequest, connectedApps, createAppConsentExample } from "../../_stage/app-consent-example";

type AppConsentDemoProps = Parameters<typeof AppConsent>[0] & Parameters<typeof ConnectedApps>[0];

function AppConsentDemo(props: AppConsentDemoProps) {
  const translate = useT();
  const example = createAppConsentExample(() => props.request, props.apps, props.onDecision, props.onRevoke, props.onRelayUse);
  return (
    <UiI18nProvider translate={translate} locale="en-US" timeZone="UTC" now={() => Date.parse("2026-12-22T12:00:00Z")}>
      <Stage ariaLabel="app consent and connected apps">
        <Pane cast="nancy" name={`${people.nancy.name} · app consent`}>
          <AppConsent request={example.request()} onDecision={example.decide} />
        </Pane>
        <Pane cast="nancy" name={`${people.nancy.name} · connected apps`}>
          <ConnectedApps apps={example.apps()} onRevoke={example.revoke} onRelayUse={example.relayUse} />
        </Pane>
      </Stage>
    </UiI18nProvider>
  );
}

const meta = {
  title: "Components/Consent/App consent and connections",
  component: AppConsent,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F8", needs: ["peer.appConsent"] } },
  args: { request: appConsentRequest, apps: [], onDecision: fn(), onRevoke: fn(), onRelayUse: fn() },
  render: args => <AppConsentDemo {...args} />,
} satisfies Meta<AppConsentDemoProps>;

export default meta;
type Story = StoryObj<typeof meta>;

export const RequestAndRevoke: Story = {
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText(/expires.*in 3 days/)).toBeVisible();
  },
};
export const ReadOnlyRequest: Story = { args: { request: { ...appConsentRequest, write: [] } } };
export const Expired: Story = { args: { request: { ...appConsentRequest, expires: "2026-12-21", status: "expired" } } };
export const Granted: Story = { args: { request: { ...appConsentRequest, status: "granted" }, apps: [appConsentRequest] } };
export const ReadOnly: Story = { args: { request: { ...appConsentRequest, status: "read-only" }, apps: [{ ...appConsentRequest, write: [] }] } };
export const Declined: Story = { args: { request: { ...appConsentRequest, status: "declined" } } };
export const ConnectedList: Story = {
  args: { apps: connectedApps },
  play: async ({ canvasElement, args, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const rowImage = (name: RegExp) => canvas.getByRole("button", { name }).closest("[data-row-main]")!.querySelector("img");
    await expect(rowImage(/open .*freqhole/)).not.toBeNull();
    await expect(rowImage(/open .*skein/)).not.toBeNull();
    await expect(rowImage(/open .*record shelf/)).toBeNull();
    await expect(canvas.getByText("group chat threads for your friends and groups.")).toBeVisible();
    await expect(canvas.getByText(t("consent-reads-chip", { scopes: "saved records" }))).toBeVisible();
    await expect(canvas.queryByRole("button", { name: /^revoke/ })).not.toBeInTheDocument();
    await userEvent.type(canvas.getByRole("searchbox"), "shelf");
    await expect(canvas.queryByText("skein")).not.toBeInTheDocument();
    await userEvent.click(canvas.getByRole("button", { name: /open .*record shelf/ }));
    await expect(canvas.getByRole("button", { name: t("consent-back") })).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: /revoke .*record shelf/ }));
    await expect(args.onRevoke).toHaveBeenCalledWith("record-shelf");
    await expect(canvas.queryByText("record shelf")).not.toBeInTheDocument();
  },
};

/** an app that can hold messages while you are offline asks whether to use it as a relay; on unless turned off. */
export const RelayRequest: Story = {
  args: { request: { ...appConsentRequest, relay: true } },
  play: async ({ canvasElement, args, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("switch", { name: t("apps-relay-use") })).toBeChecked();
    await userEvent.click(canvas.getByRole("button", { name: t("consent-grant") }));
    await expect(args.onDecision).toHaveBeenCalledWith("granted", { useRelay: true });
    await userEvent.click(canvas.getByRole("button", { name: new RegExp(`open .*${appConsentRequest.app}`) }));
    await expect(canvas.getByRole("switch", { name: t("apps-relay-use") })).toBeChecked();
  },
};

/** a connected app's screen holds its relay choice; apps that do not relay show none. */
export const ConnectedRelay: Story = {
  args: { apps: connectedApps },
  play: async ({ canvasElement, args, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: /open .*skein/ }));
    const use = canvas.getByRole("switch", { name: t("apps-relay-use") });
    await expect(use).not.toBeChecked();
    await userEvent.click(use);
    await expect(args.onRelayUse).toHaveBeenCalledWith("skein", true);
    await expect(use).toBeChecked();
    await userEvent.click(canvas.getByRole("button", { name: t("consent-back") }));
    await userEvent.click(canvas.getByRole("button", { name: /open .*record shelf/ }));
    await expect(canvas.queryByRole("switch", { name: t("apps-relay-use") })).toBeNull();
  },
};
