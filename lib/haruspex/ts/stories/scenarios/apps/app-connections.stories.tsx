import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, within } from "storybook/test";
import { Pane, Stage } from "../../_stage/stage";
import { AppConnectionsScenario } from "./app-connections-scenario";

const meta = {
  title: "Scenarios/Apps/App connections",
  parameters: { haruspex: { flow: "F8", previewOnly: true, needs: ["peer.appConsent"] } },
  render: () => {
    const [status, setStatus] = createSignal("the sample is ready.");
    return (
      <Stage ariaLabel="app connections preview">
        <Pane cast="nancy">
          <AppConnectionsScenario onStatus={setStatus} />
          <p role="status">{status()}</p>
        </Pane>
      </Stage>
    );
  },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const GrantAndRevoke: Story = {};

export const GrantAndRevokeTest: Story = {
  tags: ["!dev"],
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "grant access" }));
    await expect(canvas.getByText("sample app access: granted.")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: /open .*record club player/i }));
    await userEvent.click(canvas.getByRole("button", { name: /revoke .*record club player/i }));
    await expect(canvas.getByText("sample app access was revoked.")).toBeVisible();
  },
};
