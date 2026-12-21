import { EmptyState, useT } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";

const meta = {
  title: "Components/Shared/Empty state",
  component: EmptyState,
  tags: ["autodocs"],
  args: { title: "" },
  parameters: { docs: { description: { component: "explains why a list is empty without implying a failed load." } } },
} satisfies Meta<typeof EmptyState>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Requests: Story = {
  name: "no requests",
  render: () => {
    const t = useT();
    return <EmptyState title={t("requests-list-empty")} detail={t("requests-list-empty-detail")} />;
  },
  parameters: {
    docs: { description: { story: "there are no friend requests or outcomes to show." } },
    haruspex: { flow: "F3", matrix: [6] },
  },
};
export const Friends: Story = {
  name: "no friends yet",
  render: () => {
    const t = useT();
    return <EmptyState title={t("friends-list-empty")} detail={t("friends-list-empty-detail")} />;
  },
  parameters: {
    docs: { description: { story: "there are no accepted friends to show yet." } },
    haruspex: { flow: "F4", matrix: [6, 9] },
  },
};
