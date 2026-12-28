import { BackupRecovery, FirstRun, type BackupRecoveryView, type FirstRunProps } from "@freqhole/haruspex/solid/ui";
import { createSignal, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { statesStory } from "../../_support/states";
import { firstRunFixtures } from "../first-run/fixtures";

const demoCode = "DEMO-6984-3510";

type BackupArgs = Omit<Parameters<typeof BackupRecovery>[0], "onRestore"> & {
  onRestore: () => void; onFirstRunAction: FirstRunProps["onAction"]; onNameChange: FirstRunProps["onNameChange"];
};

function BackupDemo(args: BackupArgs) {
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
}

const meta = {
  title: "Components/Devices/Sealed backup and recovery",
  component: BackupRecovery,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "fixture walkthrough only. to try the restore preview, enter DEMO-6984-3510; do not enter a real recovery code." } },
    haruspex: { flow: "F18", needs: ["peer.sealedBackup"] },
  },
  args: { model: { status: "missing" }, onAction: fn(), onCopy: fn(), onRestore: fn(), onNameChange: fn(), onFirstRunAction: fn() },
  render: BackupDemo,
} satisfies Meta<BackupArgs>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

const states = {
  missing: { caption: "no backup yet; create one or restore from a recovery code.", args: {} },
  creating: { caption: "the sealed backup is being made.", args: { model: { status: "creating" } } },
  "create failed": { caption: "the backup could not be stored.", args: { model: { status: "create-failed", detail: "the instance could not store the backup." } } },
  "show once": { caption: "the recovery code is shown once to copy or write down.", args: { model: { status: "show-code", code: demoCode } } },
  saved: { caption: "the code is saved.", args: { model: { status: "saved" } } },
  restore: { caption: "enter a recovery code to restore.", args: { model: { status: "restore" } } },
  restoring: { caption: "the backup is being restored.", args: { model: { status: "restoring" } } },
  "restore failed": { caption: "the code did not match the backup.", args: { model: { status: "restore-failed", detail: "that code did not match the demo backup." } } },
  restored: { caption: "the backup is restored.", args: { model: { status: "restored" } } },
} satisfies Record<string, { caption: string; args: Partial<BackupArgs> }>;

export const States: Story = statesStory(states, BackupDemo);
