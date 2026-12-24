import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, within } from "storybook/test";
import { CrossAppInboxScenario, type CrossAppInboxArgs } from "./cross-app-scenario";

const meta = {
  title: "Scenarios/Inbox/Cross-app inbox",
  parameters: {
    docs: { description: { story: "nancy's inbox leaves the unknown kind inert. the other panes show a music share and an opaque card with actions supplied by a fixture host. clicks only log actions." } },
    haruspex: { flow: "F7", previewOnly: true, needs: ["inbox.crossAppDelivery", "inbox.opaqueActions"] },
  },
  args: {
    "nancy.inbox.onAction": fn(),
    "sluggo.music.onAction": fn(),
    "fritzi.opaque.onAction": fn(),
  },
  render: args => <CrossAppInboxScenario args={args} />,
} satisfies Meta<CrossAppInboxArgs>;

export default meta;
export const Static: StoryObj<typeof meta> = { name: "mixed inbox and app previews" };
export const StaticTest: StoryObj<typeof meta> = {
  tags: ["!dev"],
  play: async ({ canvasElement, args, userEvent }) => {
    const canvas = within(canvasElement);
    const inert = canvas.getByText("this version cannot open it").closest("li");
    if (!inert) throw new Error("sample unknown inbox item is missing");
    await expect(within(inert).queryByRole("button")).not.toBeInTheDocument();
    await userEvent.click(canvas.getByRole("button", { name: "open" }));
    await expect(args["nancy.inbox.onAction"]).toHaveBeenCalledWith("mix", "open", 1);
    const music = canvas.getByRole("heading", { name: "late night tapes" }).closest("article");
    if (!music) throw new Error("sample music share is missing");
    await userEvent.click(within(music).getByRole("button", { name: "accept" }));
    await expect(args["sluggo.music.onAction"]).toHaveBeenCalledWith("accept", "music-share");
    const unknown = canvas.getByRole("heading", { name: "an invitation from another app" }).closest("article");
    if (!unknown) throw new Error("sample unknown app card is missing");
    await userEvent.click(within(unknown).getByRole("button", { name: "decline" }));
    await expect(args["fritzi.opaque.onAction"]).toHaveBeenCalledWith("decline", "flyer");
    const inbox = canvasElement.querySelector<HTMLElement>(".hx-inbox-panel");
    const tabs = inbox?.querySelector<HTMLElement>("nav");
    if (!inbox || !tabs) throw new Error("sample inbox tabs are missing");
    inbox.style.width = "200px";
    const buttons = Array.from(tabs.querySelectorAll<HTMLButtonElement>("button"));
    await expect(tabs.scrollWidth).toBeGreaterThan(tabs.clientWidth);
    for (const button of buttons) await expect(button.getBoundingClientRect().top).toBe(buttons[0].getBoundingClientRect().top);
    buttons.at(-1)?.focus();
    await expect(tabs.scrollLeft).toBeGreaterThan(0);
    await userEvent.keyboard("{Enter}");
    await expect(buttons.at(-1)).toHaveAttribute("aria-current", "page");
    buttons[0].focus();
    await expect(tabs.scrollLeft).toBe(0);
  },
};
