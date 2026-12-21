import { InstanceTrust, type InstanceTrustView } from "@freqhole/haruspex/solid/ui";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { groups, issuers, rule } from "./fixtures";

const meta = {
  title: "Components/Federation/Instance trust",
  component: InstanceTrust,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F20", previewOnly: true, needs: ["peer.instanceTrust"], milestone: "FED1" } },
  args: { model: { rules: [{ ...rule, id: "rule-0" }] }, groups, issuers, onSave: fn(), onRemove: fn() },
  render: args => {
    const [rules, setRules] = createSignal<InstanceTrustView["rules"]>(args.model.rules);
    let nextId = 1;
    return <InstanceTrust model={{ rules: rules() }} groups={args.groups} issuers={args.issuers}
      onSave={(grant, id) => {
        args.onSave(grant, id);
        setRules(current => id ? current.map(row => row.id === id ? { ...grant, id } : row) : [...current, { ...grant, id: `rule-${nextId++}` }]);
      }}
      onRemove={id => { args.onRemove(id); setRules(current => current.filter(row => row.id !== id)); }} />;
  },
} satisfies Meta<typeof InstanceTrust>;

export default meta;
type Story = StoryObj<typeof meta>;
export const EditOrRemoveRule: Story = {};
export const EmptyAndAdd: Story = { args: { model: { rules: [] } } };
