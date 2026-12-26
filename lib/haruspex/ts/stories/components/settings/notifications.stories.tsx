import { createNotificationControls, NotificationSettings, SettingsHub } from "@freqhole/haruspex/solid/ui";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { storyTranslator } from "../../_support/pseudo";

const meta = {
  title: "Components/Settings/Notifications",
  parameters: { haruspex: { flow: "settings", needs: ["peer.notifications.setContext", "peer.notifications.chat-message"] } },
} satisfies Meta;
export default meta;
type Story = StoryObj;

export const Switches: Story = {
  render: () => {
    const controls = createNotificationControls();
    return <NotificationSettings controls={controls} />;
  },
  play: async ({ canvasElement, globals }) => {
    const canvas = within(canvasElement), t = storyTranslator(globals.locale);
    const master = canvas.getByRole("switch", { name: t("settings-notifications-enabled") });
    const notification = canvas.getByRole("switch", { name: t("settings-notifications-new-notification") });
    await expect(canvas.getAllByRole("switch")).toHaveLength(4);
    await userEvent.click(notification);
    await expect(notification).not.toBeChecked();
    await userEvent.click(master);
    await expect(master).not.toBeChecked();
    for (const toggle of canvas.getAllByRole("switch").slice(1)) await expect(toggle).toBeDisabled();
    await userEvent.click(master);
    await expect(notification).not.toBeChecked();
    await userEvent.click(notification);
    await expect(notification).toBeChecked();
    await userEvent.keyboard(" ");
    await expect(notification).not.toBeChecked();
    await userEvent.keyboard("{Enter}");
    await expect(notification).toBeChecked();
  },
};

export const MasterOff: Story = {
  render: () => {
    const controls = createNotificationControls({
      initial: { enabled: false, friendOnline: true, notification: false, chatMessage: true },
    });
    return <NotificationSettings controls={controls} />;
  },
};

export const SettingsNavigation: Story = {
  render: () => {
    const [screen, setScreen] = createSignal<"notifications" | null>(null);
    const controls = createNotificationControls();
    return <SettingsHub screen={screen()} onScreenChange={value => setScreen(value === "notifications" ? value : null)}
      reachability={{ value: "friends", onChange: () => {} }} presence={{ value: "friends", onChange: () => {} }}
      notifications={controls} />;
  },
  play: async ({ canvasElement, globals }) => {
    const canvas = within(canvasElement), t = storyTranslator(globals.locale);
    const search = canvas.getByRole("searchbox", { name: t("settings-hub-search") });
    await userEvent.type(search, t("settings-notifications-title"));
    const row = canvas.getByRole("button", { name: new RegExp(t("settings-notifications-title")) });
    await userEvent.click(row);
    await expect(canvas.getByRole("heading", { name: t("settings-notifications-title") })).toBeVisible();
    await expect(canvas.getAllByRole("switch")).toHaveLength(4);
    await userEvent.keyboard("{Escape}");
    await expect(canvas.getByRole("button", { name: new RegExp(t("settings-notifications-title")) })).toHaveFocus();
  },
};
