import { AppConsent, ConnectedApps, UiI18nProvider, useT } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { people } from "../../_data/cast";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";
import { inState, statesStory } from "../../_support/states";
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
  title: "Components/Federation/Apps/App consent",
  component: AppConsent,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F8", needs: ["peer.appConsent"] } },
  args: { request: appConsentRequest, apps: [], onDecision: fn(), onRevoke: fn(), onRelayUse: fn() },
  render: args => <AppConsentDemo {...args} />,
} satisfies Meta<AppConsentDemoProps>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  parameters: { docs: { description: { story: "an app asks for access; grant it, then open it in the connected apps and revoke it." } } },
  play: autoplay(async ({ args, canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    await expect(canvas.getByText(/expires.*in 3 days/)).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: t("consent-grant") }));
    await expect(args.onDecision).toHaveBeenCalledWith("granted", undefined);
    await userEvent.click(canvas.getByRole("button", { name: /open .*record club player/i }));
    await userEvent.click(canvas.getByRole("button", { name: /revoke .*record club player/i }));
    await expect(args.onRevoke).toHaveBeenCalledWith(appConsentRequest.id);
  }),
};

const states = {
  "read-only request": { caption: "the app asks only to read.", args: { request: { ...appConsentRequest, write: [] } } },
  expired: { caption: "the request ran out before an answer.", args: { request: { ...appConsentRequest, expires: "2026-12-21", status: "expired" } } },
  granted: { caption: "the request was granted and the app is connected.", args: { request: { ...appConsentRequest, status: "granted" }, apps: [appConsentRequest] } },
  "read-only": {
    caption: "the request was granted read-only.",
    args: { request: { ...appConsentRequest, status: "read-only" }, apps: [{ ...appConsentRequest, write: [] }] },
  },
  declined: { caption: "the request was declined.", args: { request: { ...appConsentRequest, status: "declined" } } },
  "relay request": {
    caption: "an app that can hold messages while you are offline asks whether to use it as a relay; on unless turned off.",
    args: { request: { ...appConsentRequest, relay: true } },
  },
  "connected apps": {
    caption: "the connected apps, searchable; each app's screen holds its relay choice and a revoke. apps that do not relay show none.",
    args: { apps: connectedApps },
  },
} satisfies Record<string, { caption: string; args: Partial<AppConsentDemoProps> }>;

export const States: Story = {
  ...statesStory(states, (args: AppConsentDemoProps) => <AppConsentDemo {...args} />),
  play: autoplay(async ({ canvasElement, args, globals }) => {
    const t = storyTranslator(globals.locale);

    const relay = inState(canvasElement, "relay request");
    await expect(relay.getByRole("switch", { name: t("apps-relay-use") })).toBeChecked();
    await userEvent.click(relay.getByRole("button", { name: t("consent-grant") }));
    await expect(args.onDecision).toHaveBeenCalledWith("granted", { useRelay: true });
    await userEvent.click(relay.getByRole("button", { name: new RegExp(`open .*${appConsentRequest.app}`) }));
    await expect(relay.getByRole("switch", { name: t("apps-relay-use") })).toBeChecked();

    const canvas = inState(canvasElement, "connected apps");
    const rowImage = (name: RegExp) => canvas.getByRole("button", { name }).closest("[data-row-main]")!.querySelector("img");
    await expect(rowImage(/open .*freqhole/)).not.toBeNull();
    await expect(rowImage(/open .*skein/)).not.toBeNull();
    await expect(rowImage(/open .*record shelf/)).toBeNull();
    await expect(canvas.getByText("group chat threads for your friends and groups.")).toBeVisible();
    await expect(canvas.getByText(t("consent-reads-chip", { scopes: "saved records" }))).toBeVisible();
    await expect(canvas.queryByRole("button", { name: /^revoke/ })).not.toBeInTheDocument();

    await userEvent.click(canvas.getByRole("button", { name: /open .*skein/ }));
    const use = canvas.getByRole("switch", { name: t("apps-relay-use") });
    await expect(use).not.toBeChecked();
    await userEvent.click(use);
    await expect(args.onRelayUse).toHaveBeenCalledWith("skein", "use");
    await expect(use).toBeChecked();
    await userEvent.click(canvas.getByRole("button", { name: t("consent-back") }));

    await userEvent.type(canvas.getByRole("searchbox"), "shelf");
    await expect(canvas.queryByText("skein")).not.toBeInTheDocument();
    await userEvent.click(canvas.getByRole("button", { name: /open .*record shelf/ }));
    await expect(canvas.getByRole("button", { name: t("consent-back") })).toBeVisible();
    await expect(canvas.queryByRole("switch", { name: t("apps-relay-use") })).toBeNull();
    await userEvent.click(canvas.getByRole("button", { name: /revoke .*record shelf/ }));
    await expect(args.onRevoke).toHaveBeenCalledWith("record-shelf");
    await expect(canvas.queryByText("record shelf")).not.toBeInTheDocument();
  }),
};
