import { PresenceAudienceChoice, ReachabilityChoice, SegmentedChoice } from "@freqhole/haruspex/solid/ui";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";
import { requestOptions, visibilityOptions } from "./fixtures";

const meta = {
  title: "Components/Settings/Choices",
  parameters: {
    castFrame: "nancy",
    docs: { description: { component: "the settings choices: presence audience, reachability, and the segmented choice they share the look of. each is a labelled radio group; the host owns the value." } },
    haruspex: { flow: "settings", needs: ["peer.settings"] },
  },
  args: { onPresence: fn(), onReachability: fn(), onVisibility: fn() },
} satisfies Meta<{ onPresence: (value: string) => void; onReachability: (value: string) => void; onVisibility: (value: string) => void }>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: args => {
    const [presence, setPresence] = createSignal<"friends" | "everyone" | "nobody">("friends");
    const [reach, setReach] = createSignal<"friends" | "open" | "nobody">("friends");
    const [visibility, setVisibility] = createSignal("friends");
    return <div style={{ display: "grid", gap: "1.5rem" }}>
      <PresenceAudienceChoice value={presence()} onChange={next => { args.onPresence(next); setPresence(next); }} />
      <ReachabilityChoice value={reach()} relayCount={1} onChange={next => { args.onReachability(next); setReach(next); }} />
      <SegmentedChoice label="who can see your profile" options={visibilityOptions} value={visibility()}
        onChange={next => { args.onVisibility(next); setVisibility(next); }} />
      <SegmentedChoice label="who can send you friend requests" options={requestOptions} value="everyone" onChange={() => {}} />
      <SegmentedChoice label="who can see your profile" options={visibilityOptions} value="friends" onChange={() => {}}
        disabled description="saving your previous change" />
    </div>;
  },
  play: autoplay(async ({ canvasElement, args, globals }) => {
    const canvas = within(canvasElement);
    const t = storyTranslator(globals.locale);
    const [presence, reach, visibility, , saving] = canvas.getAllByRole("radiogroup").map(group => within(group));
    for (const value of ["friends", "everyone", "nobody"] as const) {
      const radio = presence.getByRole("radio", { name: t(`settings-presence-${value}`) });
      if (value !== "friends") {
        await userEvent.click(radio);
        await expect(args.onPresence).toHaveBeenCalledWith(value);
      }
      await expect(radio).toHaveAttribute("aria-checked", "true");
      await expect(canvas.getByText(t(`settings-presence-${value}-detail`))).toBeVisible();
    }
    // the no-relays warning (relay count 0) is checked in the settings screen story.
    for (const value of ["friends", "open", "nobody"] as const) {
      const radio = reach.getByRole("radio", { name: t(`settings-reachability-${value}`) });
      if (value !== "friends") {
        await userEvent.click(radio);
        await expect(args.onReachability).toHaveBeenCalledWith(value);
      }
      await expect(radio).toHaveAttribute("aria-checked", "true");
      await expect(canvas.getByText(t(`settings-reachability-${value}-detail`))).toBeVisible();
      if (value !== "nobody") await expect(canvas.queryByRole("note")).not.toBeInTheDocument();
    }
    await expect(canvas.getByRole("note")).toHaveTextContent(t("settings-reachability-nobody-warning"));
    await expect(canvas.queryByText(t("settings-reachability-no-relays"))).not.toBeInTheDocument();
    const next = visibility.getAllByRole("radio").find(radio => radio.getAttribute("aria-checked") !== "true")!;
    await userEvent.click(next);
    await expect(next).toHaveAttribute("aria-checked", "true");
    await expect(args.onVisibility).toHaveBeenCalled();
    for (const radio of saving.getAllByRole("radio")) await expect(radio).toBeDisabled();
  }),
};
