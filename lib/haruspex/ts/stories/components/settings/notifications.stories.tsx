import { createNotificationControls, NotificationSettings, SettingsHub } from "@freqhole/haruspex/solid/ui";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { storyTranslator } from "../../_support/pseudo";

const meta = {
  title: "Components/Settings/Notifications",
  parameters: { haruspex: { flow: "settings" } },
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
    const chats = canvas.getByRole("switch", { name: t("settings-notifications-chats") });
    await expect(canvas.getAllByRole("switch")).toHaveLength(5);
    await userEvent.click(chats);
    await expect(chats).not.toBeChecked();
    await userEvent.click(notification);
    await expect(notification).not.toBeChecked();
    await userEvent.click(master);
    await expect(master).not.toBeChecked();
    for (const toggle of canvas.getAllByRole("switch").slice(1)) await expect(toggle).toBeDisabled();
    await expect(chats).not.toBeChecked();
    await userEvent.click(master);
    await expect(notification).not.toBeChecked();
    await expect(chats).not.toBeChecked();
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
      initial: { enabled: false, chats: true, friendOnline: true, notification: false, chatMessage: true },
    });
    return <NotificationSettings controls={controls} />;
  },
  play: async ({ canvasElement, globals }) => {
    const canvas = within(canvasElement), t = storyTranslator(globals.locale);
    const chats = canvas.getByRole("switch", { name: t("settings-notifications-chats") });
    await expect(chats).toBeDisabled();
    await expect(chats).toBeChecked();
    await userEvent.click(canvas.getByRole("switch", { name: t("settings-notifications-enabled") }));
    await expect(chats).not.toBeDisabled();
    await expect(chats).toBeChecked();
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
    await expect(canvas.getAllByRole("switch")).toHaveLength(5);
    await userEvent.keyboard("{Escape}");
    await expect(canvas.getByRole("button", { name: new RegExp(t("settings-notifications-title")) })).toHaveFocus();
  },
};
