import { BackupRecovery, FirstRun, type BackupRecoveryView, type FirstRunProps } from "@freqhole/haruspex/solid/ui";
import { createSignal, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { firstRunFixtures } from "../first-run/fixtures";

const demoCode = "DEMO-6984-3510";

const meta = {
  title: "Components/Devices/Sealed backup and recovery",
  component: BackupRecovery,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "fixture walkthrough only. to try the restore preview, enter DEMO-6984-3510; do not enter a real recovery code." } },
    haruspex: { flow: "F18", previewOnly: true, needs: ["peer.sealedBackup"], milestone: "DEV2" },
  },
  args: { model: { status: "missing" }, onAction: fn(), onCopy: fn(), onRestore: fn(), onNameChange: fn(), onFirstRunAction: fn() },
  render: args => {
    const [model, setModel] = createSignal<BackupRecoveryView>(args.model);
    const [copyStatus, setCopyStatus] = createSignal<string>();
    return (
      <FirstRun model={firstRunFixtures.backup} onNameChange={args.onNameChange} onAction={args.onFirstRunAction} backup={<>
        <Show when={model().status === "restore" || model().status === "restore-failed"}>
          <p class="hx-flow-notice">use {demoCode} for this preview. do not enter a real recovery code.</p>
        </Show>
        <BackupRecovery
          model={model()} copyStatus={copyStatus()}
          onAction={action => {
            args.onAction(action);
            if (action === "create") setModel({ status: "show-code", code: demoCode });
            if (action === "saved") setModel({ status: "saved" });
            if (action === "open-restore") setModel({ status: "restore" });
            if (action === "cancel-restore") setModel({ status: "missing" });
          }}
          onCopy={code => {
            args.onCopy(code);
            if (!navigator.clipboard) { setCopyStatus("could not copy; copy the code by hand."); return; }
            void navigator.clipboard.writeText(code).then(
              () => setCopyStatus("demo code copied"),
              () => setCopyStatus("could not copy; copy the code by hand."),
            );
          }}
          onRestore={code => {
            args.onRestore();
            setModel(code === demoCode ? { status: "restored" } : { status: "restore-failed", detail: "that code did not match the demo backup." });
          }}
        />
      </>} />
    );
  },
} satisfies Meta<Omit<Parameters<typeof BackupRecovery>[0], "onRestore"> & {
  onRestore: () => void; onFirstRunAction: FirstRunProps["onAction"]; onNameChange: FirstRunProps["onNameChange"];
}>;

export default meta;
type Story = StoryObj<typeof meta>;
export const CreateAndSave: Story = {};
export const Creating: Story = { args: { model: { status: "creating" } } };
export const CreateFailed: Story = { args: { model: { status: "create-failed", detail: "the instance could not store the backup." } } };
export const ShowOnce: Story = { args: { model: { status: "show-code", code: demoCode } } };
export const Saved: Story = { args: { model: { status: "saved" } } };
export const Restore: Story = { args: { model: { status: "restore" } } };
export const Restoring: Story = { args: { model: { status: "restoring" } } };
export const RestoreFailed: Story = { args: { model: { status: "restore-failed", detail: "that code did not match the demo backup." } } };
export const Restored: Story = { args: { model: { status: "restored" } } };
