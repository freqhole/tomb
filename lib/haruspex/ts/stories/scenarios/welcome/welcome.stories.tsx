import { ConnectedApps, ShareList, SocialPanel } from "@freqhole/haruspex/solid/ui";
import { createSignal, onCleanup, onMount, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, waitFor, within } from "storybook/test";
import { shareItems } from "../../components/inbox/fixtures";
import { richDevices } from "../../components/devices/fixtures";
import { nancyAvatar } from "../../_data/cast";
import { connectedApps } from "../../_stage/app-consent-example";
import { DeviceManagementScenario } from "../devices/device-management-scenario";
import { closeSocialScenarioWorld, type SocialScenarioWorld } from "../friends/scenario-world";
import { GroupScenario } from "../groups/group-scenario";
import { storyTranslator } from "../../_support/pseudo";
import { WelcomeConversations } from "./welcome-conversations";
import { createWelcomeDemoWorld } from "./welcome-world";
import "./welcome.css";

function WelcomeDemo(props: { world: SocialScenarioWorld }) {
  const [apps, setApps] = createSignal(connectedApps);
  const [groupStatus, setGroupStatus] = createSignal("");
  const [deviceStatus, setDeviceStatus] = createSignal("");
  const [shareStatus, setShareStatus] = createSignal("");
  const tabs = [
    { id: "groups", label: "groups", content: <><GroupScenario peer={props.world.peers.nancy} onStatus={setGroupStatus} onBusy={() => {}} /><Show when={groupStatus()}><p role="status" class="sb-welcome__status">{groupStatus()}</p></Show></> },
    { id: "conversations", label: "conversations", content: <WelcomeConversations /> },
    { id: "devices", label: "devices", content: <><DeviceManagementScenario initialModel={richDevices} onStatus={setDeviceStatus} /><Show when={deviceStatus()}><p role="status" class="sb-welcome__status">{deviceStatus()}</p></Show></> },
    { id: "apps", label: "apps", content: <ConnectedApps apps={apps()} onRevoke={id => setApps(current => current.filter(app => app.id !== id))} /> },
    // needs: inbox.dismiss: the peer has no inbox dismiss yet, so a dismissed sample share only stays hidden here.
    { id: "shares", label: "shares", content: <><ShareList shares={shareItems} onAction={(_id, action) => setShareStatus(action === "open" ? "this sample does not open another app." : "the sample share was dismissed.")} /><Show when={shareStatus()}><p role="status" class="sb-welcome__status">{shareStatus()}</p></Show></> },
  ];
  return <SocialPanel peer={props.world.peers.nancy} extraTabs={tabs} />;
}

function WelcomePanel() {
  const [world, setWorld] = createSignal<SocialScenarioWorld>();
  const [error, setError] = createSignal<string>();
  let disposed = false;
  onMount(() => {
    void createWelcomeDemoWorld().then(async current => {
      if (disposed) await closeSocialScenarioWorld(current);
      else setWorld(current);
    }).catch(cause => {
      console.error("could not prepare welcome sample", cause);
      if (!disposed) setError(cause instanceof Error ? cause.message : String(cause));
    });
  });
  onCleanup(() => {
    disposed = true;
    const current = world();
    if (current) void closeSocialScenarioWorld(current).catch(cause => console.error("could not close welcome sample", cause));
  });
  return (
    <div class="sb-welcome">
      <Show when={!error()} fallback={<p role="alert">{error()}</p>}>
        <Show when={world()} fallback={<p role="status">preparing nancy's sample</p>}>
          {current => <WelcomeDemo world={current()} />}
        </Show>
      </Show>
    </div>
  );
}

const meta = {
  title: "Welcome",
  parameters: {
    haruspex: { flow: "welcome", previewOnly: false, needs: [], compactDocs: true },
    docs: { description: { story: "explore nancy's sample identity. all data and simulated interactions stay in memory." } },
  },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const LocalProfile: Story = {
  tags: ["!dev"],
  render: () => <WelcomePanel />,
  play: async context => {
    const canvas = within(context.canvasElement);
    const trigger = await canvas.findByRole("button", { name: /nancy.*panel/i }, { timeout: 30000 });
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    const avatar = trigger.querySelector<HTMLImageElement>(".hx-panel-toolbar__avatar img");
    await expect(avatar).toHaveAttribute("src", nancyAvatar);
    await waitFor(() => expect(avatar?.naturalWidth).toBeGreaterThan(0));
    await context.userEvent.click(trigger);
    const panel = within(canvas.getByRole("region", { name: /nancy.*social panel/i }));
    await expect(trigger.getAttribute("aria-label")?.replace(/[\u2066-\u2069]/gu, ""))
      .toContain("requests and invitations (waiting: 1)");
    const social = within(panel.getByRole("tabpanel", { name: "friends" }));
    const offline = social.queryByRole("button", { name: new RegExp(`^${storyTranslator(context.globals.locale)("friends-list-offline")}`) });
    if (offline?.getAttribute("aria-expanded") === "false") await context.userEvent.click(offline);
    for (const name of ["sluggo", "fritzi", "rollo", "butch", "irma", "oona", "phil"]) {
      await expect(social.getByText(new RegExp(`^${name}\\b`, "i"))).toBeVisible();
    }
    await context.userEvent.click(social.getByRole("radio", { name: storyTranslator(context.globals.locale)("friends-view-groups") }));
    await expect(social.getByText(storyTranslator(context.globals.locale)("groups-owner", { name: "rollo" }))).toBeVisible();
    await expect(social.getByRole("button", { name: storyTranslator(context.globals.locale)("groups-invitation-accept") })).toBeVisible();
    await context.userEvent.click(social.getByRole("radio", { name: storyTranslator(context.globals.locale)("friends-view-friends") }));
    await context.userEvent.click(panel.getByRole("tab", { name: "profile" }));
    await expect(panel.getByRole("tabpanel", { name: "profile" }).querySelector(".hx-person__avatar img")).toHaveAttribute("src", nancyAvatar);
    await context.userEvent.click(panel.getByRole("tab", { name: "groups" }));
    const groups = within(panel.getByRole("tabpanel", { name: "groups" }));
    await expect(groups.getByText("record club")).toBeVisible();
    await expect(groups.getByText("neighbors")).toBeVisible();
    await context.userEvent.click(groups.getByRole("button", { name: /open .*record club/i }));
    await expect(groups.getByText("fritzi")).toBeVisible();
    await expect(groups.getByText("irma")).toBeVisible();
    await context.userEvent.click(panel.getByRole("tab", { name: "conversations" }));
    await context.userEvent.click(panel.getByRole("button", { name: /sluggo/ }));
    const message = panel.getByRole("textbox", { name: "message" });
    await context.userEvent.type(message, "first message{Enter}");
    await expect(await panel.findByText("sounds good, see you there")).toBeVisible();
    await context.userEvent.type(message, "second message{Enter}");
    await waitFor(() => {
      const row = panel.getByText("second message").closest("[data-message-id]");
      expect(row?.querySelector(".hx-chat-reactions__chip")).not.toBeNull();
    });
    await context.userEvent.type(message, "third message{Enter}");
    await waitFor(() => expect(panel.getAllByText("sounds good, see you there")).toHaveLength(2));
    await context.userEvent.click(trigger);
    await context.userEvent.click(trigger);
    const reopened = within(canvas.getByRole("region", { name: /nancy.*social panel/i }));
    await expect(reopened.getByText("third message")).toBeVisible();
    await expect(reopened.getByRole("tab", { name: "conversations" })).toHaveAttribute("aria-selected", "true");
    await context.userEvent.click(reopened.getByRole("button", { name: storyTranslator(context.globals.locale)("chat-conversations-back") }));
    await context.userEvent.click(reopened.getByRole("button", { name: /butch/ }));
    await expect(reopened.getByText(/butch has blocked nancy/)).toBeVisible();
    await expect(reopened.queryByRole("textbox", { name: "message" })).not.toBeInTheDocument();
    await context.userEvent.click(reopened.getByRole("tab", { name: "devices" }));
    await expect(reopened.getByText("laptop")).toBeVisible();
    await expect(reopened.getByText("phone")).toBeVisible();
    await expect(reopened.getByText("tablet")).toBeVisible();
    await context.userEvent.click(reopened.getByRole("button", { name: /open .*phone/i }));
    await expect(reopened.getByRole("button", { name: /remove .*phone/i })).toBeVisible();
    await context.userEvent.click(reopened.getByRole("button", { name: storyTranslator(context.globals.locale)("devices-back") }));
    await context.userEvent.click(reopened.getByRole("tab", { name: "apps" }));
    await expect(reopened.getByText("freqhole")).toBeVisible();
    await expect(reopened.getByText("skein")).toBeVisible();
    await expect(reopened.getByText(storyTranslator(context.globals.locale)("consent-reads-chip", { scopes: "profile, friends" }))).toBeVisible();
    await context.userEvent.click(reopened.getByRole("button", { name: /open .*skein/i }));
    await context.userEvent.click(reopened.getByRole("button", { name: /revoke .*skein/i }));
    await expect(reopened.queryByText("skein")).not.toBeInTheDocument();
    await context.userEvent.click(reopened.getByRole("tab", { name: "shares" }));
    await expect(reopened.getByText("a mix from sluggo")).toBeVisible();
    await expect(reopened.getByText("an invitation from another app")).toBeVisible();
    const unknown = reopened.getByText("an invitation from another app").closest<HTMLElement>('[role="listitem"]');
    if (!unknown) throw new Error("unknown sample share is missing");
    await expect(within(unknown).queryByRole("button", { name: /^open/ })).not.toBeInTheDocument();
    await context.userEvent.click(within(unknown).getByRole("button", { name: /dismiss .*another app/ }));
    await expect(reopened.queryByText("an invitation from another app", { selector: ".hx-person__name" })).not.toBeInTheDocument();
    await context.userEvent.click(reopened.getByRole("button", { name: storyTranslator(context.globals.locale)("inbox-share-undo") }));
    await expect(reopened.getByText("an invitation from another app")).toBeVisible();

    const first = await createWelcomeDemoWorld();
    try {
      expect((await first.peers.nancy.snapshot()).groups.invites.some(item => item.group.owner.name === "rollo")).toBe(true);
      expect((await first.peers.nancy.profile.update({ name: "changed sample" })).ok).toBe(true);
      const second = await createWelcomeDemoWorld();
      try {
        expect((await second.peers.nancy.snapshot()).self.name).toBe("nancy");
        expect((await second.peers.butch.snapshot()).blocked.some(person => person.id === second.peers.nancy.key)).toBe(true);
      } finally {
        await closeSocialScenarioWorld(second);
      }
    } finally {
      await closeSocialScenarioWorld(first);
    }
  },
};
