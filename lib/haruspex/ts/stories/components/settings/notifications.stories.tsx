import { createNotificationControls, NotificationSettings } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";

const meta = {
  title: "Components/Settings/Notifications",
  parameters: { haruspex: { flow: "settings" } },
} satisfies Meta;
export default meta;
type Story = StoryObj;

// reaching this screen from the settings hub search is checked in the settings hub story.
export const Default: Story = {
  render: () => {
    const controls = createNotificationControls();
    return <NotificationSettings controls={controls} />;
  },
  play: autoplay(async ({ canvasElement, globals }) => {
    const canvas = within(canvasElement), t = storyTranslator(globals.locale);
    const master = canvas.getByRole("switch", { name: t("settings-notifications-enabled") });
    const notification = canvas.getByRole("switch", { name: t("settings-notifications-new-notification") });
    const chats = canvas.getByRole("switch", { name: t("settings-notifications-chats") });
    await expect(canvas.getAllByRole("switch")).toHaveLength(5);
    // the master switch disables the rest and keeps their values.
    await userEvent.click(master);
    await expect(master).not.toBeChecked();
    for (const toggle of canvas.getAllByRole("switch").slice(1)) await expect(toggle).toBeDisabled();
    await expect(chats).toBeChecked();
    await userEvent.click(master);
    await expect(chats).not.toBeDisabled();
    await expect(chats).toBeChecked();
    await userEvent.click(chats);
    await expect(chats).not.toBeChecked();
    await userEvent.click(notification);
    await expect(notification).not.toBeChecked();
    await userEvent.click(master);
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
  }),
};
