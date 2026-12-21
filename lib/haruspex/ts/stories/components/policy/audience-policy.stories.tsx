import { AudiencePolicy, PanelPopover, useT, type PanelPopoverProps } from "@freqhole/haruspex/solid/ui";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { people } from "../../_data/cast";

const meta = {
  title: "Components/Policy/Audience and blocked people",
  component: AudiencePolicy,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F11", previewOnly: true, needs: ["peer.settings"], milestone: "M4" } },
  args: {
    audiences: { friend: "everyone", message: "friends", profile: "nobody", online: "friends" },
    blocked: [people.butch], relay: false,
    onAudienceChange: fn(), onUnblock: fn(), onRelayChange: fn(), onSelect: fn(),
  },
  render: args => {
    const [audiences, setAudiences] = createSignal(args.audiences);
    const [blocked, setBlocked] = createSignal(args.blocked);
    const [relay, setRelay] = createSignal(args.relay);
    const t = useT();
    return (
      <PanelPopover ariaLabel={`${people.nancy.name}'s settings`} tabs={[{ id: "settings", label: t("settings-title") }]} selected="settings" onSelect={args.onSelect}>
        <AudiencePolicy audiences={audiences()} blocked={blocked()} relay={relay()}
          onAudienceChange={(field, audience) => { args.onAudienceChange(field, audience); setAudiences(value => ({ ...value, [field]: audience })); }}
          onUnblock={id => { args.onUnblock(id); setBlocked(value => value.filter(person => person.id !== id)); }}
          onRelayChange={value => { args.onRelayChange(value); setRelay(value); }} />
      </PanelPopover>
    );
  },
} satisfies Meta<Parameters<typeof AudiencePolicy>[0] & Pick<PanelPopoverProps, "onSelect">>;

export default meta;
type Story = StoryObj<typeof meta>;
export const MatrixAndBlocked: Story = {};
export const NobodyBlocked: Story = { args: { blocked: [] } };
