import { BackupRecovery } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fireEvent, fn, userEvent, waitFor, within } from "storybook/test";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";
import { inState, statesStory } from "../../_support/states";

type BackupArgs = Parameters<typeof BackupRecovery>[0];
const demoCode = "DEMO-6984-3510";

const meta = {
  title: "Components/Devices/Backup file and recovery code",
  component: BackupRecovery,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "fixture walkthrough only; do not enter a real recovery code." } },
    haruspex: { flow: "F18", needs: ["peer.backup.exportFile", "bootstrap.restoreFile"] },
  },
  args: { model: { status: "restore" }, onAction: fn(), onOpen: fn() },
} satisfies Meta<BackupArgs>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  play: autoplay(async ({ canvasElement, args, globals }) => {
    const t = storyTranslator(globals.locale);
    const form = within(canvasElement);
    await userEvent.upload(form.getByLabelText(t("devices-backup-file")), new File([new Uint8Array([1, 2, 3])], "nancy.haruspex-backup"));
    await userEvent.type(form.getByLabelText(t("devices-backup-code")), demoCode);
    // the browser's own check does not see a file set by the test, so the form is submitted directly.
    fireEvent.submit(form.getByRole("button", { name: t("devices-backup-open") }).closest("form")!);
    await waitFor(() => expect(args.onOpen).toHaveBeenCalledWith(new Uint8Array([1, 2, 3]), demoCode));
  }),
};

const states = {
  "show once": { caption: "a new recovery code, shown once to copy, scan or write down.", args: { model: { status: "show-code", code: demoCode } } },
  restore: {
    caption: "the backup file is optional when looking up by recovery code.",
    args: { onLookup: fn(), fileOptional: true },
  },
  opening: { caption: "the file is being opened.", args: { model: { status: "restoring" } } },
  "wrong code": { caption: "the code or file was refused; try again.", args: { model: { status: "restore-failed", detail: "that code does not open this file." } } },
  import: { caption: "import history into this identity.", args: { purpose: "import" } },
} satisfies Record<string, { caption: string; args: Partial<BackupArgs> }>;

export const States: Story = {
  ...statesStory(states, (args: BackupArgs) => <BackupRecovery {...args} />),
  play: autoplay(async ({ canvasElement, args, globals }) => {
    const t = storyTranslator(globals.locale);
    const once = inState(canvasElement, "show once");
    await expect(once.getByText(t("devices-backup-save-code"))).toBeVisible();
    await expect(once.getByText(t("devices-backup-once"))).toBeVisible();
    await userEvent.click(once.getByRole("button", { name: t("devices-backup-saved-it") }));
    await expect(args.onAction).toHaveBeenCalledWith("saved");
    const restore = inState(canvasElement, "restore");
    await expect(restore.getByLabelText(t("devices-backup-file-optional"))).not.toBeRequired();
    const opening = inState(canvasElement, "opening");
    await expect(opening.getByRole("status")).toHaveTextContent(t("devices-backup-opening"));
    await expect(opening.getByRole("button", { name: t("devices-backup-open") })).toBeDisabled();
    await expect(inState(canvasElement, "wrong code").getByRole("alert")).toHaveTextContent("that code does not open this file.");
    await expect(inState(canvasElement, "import").getByRole("button", { name: t("backup-import") })).toBeVisible();
  }),
};
