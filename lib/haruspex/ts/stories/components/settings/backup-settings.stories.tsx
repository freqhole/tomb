import { BackupSettings } from "@freqhole/haruspex/solid/ui";
import type { BackupImported, BackupReasonCode, BackupResult, PeerBackup, RecoveryCodeState } from "@freqhole/haruspex/peer";
import { castKey } from "@freqhole/haruspex/testing";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fireEvent, fn, userEvent, waitFor, within } from "storybook/test";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";
import { inState, statesStory } from "../../_support/states";

const demoCode = "DEMO-6984-3510";
const addedAt = Date.UTC(2026, 11, 1, 12);
const summary = { deviceOps: 4, friends: 12, apps: 3, groups: 2, threads: 9, messages: 214, avatar: "included" } as const;
const ok = <T,>(value: T): Promise<BackupResult<T>> => Promise.resolve({ ok: true, value });
const unavailable = async () => ({ ok: false, reason: "failed", detail: "not available in this example" } as const);

type Fake = { code?: Partial<RecoveryCodeState>; first?: boolean; avatar?: "missing"; imported?: Partial<BackupImported>; refuse?: BackupReasonCode };

/** a fixture backup: no relay, no real keys. */
function fakeBackup(fake: Fake = {}): PeerBackup {
  const code: RecoveryCodeState = { state: "armed", key: castKey("nancy"), addedAt, stale: false, ...fake.code };
  let copyOn = false;
  const copyView = (state: "off" | "saving") => ({
    copies: [{ app: "garden", hub: castKey("rollo"), state, savedAt: null, reason: null }],
    codeStale: false,
  });
  const setCopy = fn(async (_app: string, on: boolean) => {
    copyOn = on;
    return ok({ recoveryCode: null, copies: copyView(copyOn ? "saving" : "off") });
  });
  return {
    status: unavailable, enable: unavailable, disable: unavailable, rotate: unavailable, restore: unavailable, usage: unavailable,
    copies: async () => ok(copyView(copyOn ? "saving" : "off")),
    setCopy,
    refreshCopies: unavailable, findCopy: unavailable,
    exportFile: scope => ok({ bytes: new Uint8Array([1]), recoveryCode: fake.first ? demoCode : null, scope, summary: { ...summary, avatar: fake.avatar ?? "included" } }),
    recoveryCode: () => ok(code),
    newRecoveryCode: () => ok(demoCode),
    revokeRecoveryCode: () => ok({ ...code, state: "removed" }),
    importFile: async () => fake.refuse
      ? { ok: false, reason: fake.refuse, detail: "sample refusal" }
      : { ok: true, value: { scope: "full", createdAt: addedAt, threads: 9, messages: 214, skipped: [], ...fake.imported } },
  };
}

type Args = { backup: PeerBackup; onErase: () => void; onSave: () => void };

const meta = {
  title: "Components/Settings/Backup file",
  component: BackupSettings,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "settings", needs: ["peer.backup.exportFile", "peer.backup.recoveryCode", "peer.backup.importFile"] } },
  args: { backup: fakeBackup(), onErase: fn(), onSave: fn() },
} satisfies Meta<Args>;
export default meta;
type Story = StoryObj<typeof meta>;

async function importFile(canvas: ReturnType<typeof within>, t: ReturnType<typeof storyTranslator>) {
  await userEvent.click(canvas.getByRole("button", { name: t("backup-import") }));
  await expect(canvas.getByText(t("backup-import-linked"))).toBeVisible();
  await userEvent.upload(canvas.getByLabelText(t("devices-backup-file")), new File([new Uint8Array([1])], "nancy.haruspex-backup"));
  await userEvent.type(canvas.getByLabelText(t("devices-backup-code")), demoCode);
  // the browser's own check does not see a file set by the test, so the form is submitted directly.
  fireEvent.submit(canvas.getByRole("button", { name: t("backup-import") }).closest("form")!);
}

export const Default: Story = {
  play: autoplay(async ({ canvasElement, args, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("radio", { name: new RegExp(t("backup-size-full")) })).toBeChecked();
    await userEvent.click(canvas.getByRole("radio", { name: new RegExp(t("backup-size-small")) }));
    const copy = canvas.getByRole("switch", { name: "garden" });
    await expect(copy).not.toBeChecked();
    await userEvent.click(copy);
    await expect(args.backup.setCopy).toHaveBeenCalledWith("garden", true);
    await waitFor(() => expect(canvas.getByRole("switch", { name: "garden" })).toBeChecked());
    await userEvent.click(canvas.getByRole("button", { name: t("backup-download") }));
    await expect(await canvas.findByText(t("backup-downloaded"))).toBeVisible();
    await expect(args.onSave).toHaveBeenCalledWith(expect.objectContaining({ scope: "small" }));
    await importFile(canvas, t);
    await expect(await canvas.findByText(t("backup-imported", { messages: 214, threads: 9 }))).toBeVisible();
  }),
};

const states = {
  armed: { caption: "a recovery code is set; download a small or full file.", args: {} },
  "no code": { caption: "no recovery code yet; the first download makes one.", args: { backup: fakeBackup({ code: { state: "none", key: null, addedAt: null } }) } },
  "first download": { caption: "the first download shows the new recovery code once.", args: { backup: fakeBackup({ code: { state: "none", key: null, addedAt: null }, first: true }) } },
  stale: { caption: "the device list changed since the code was made.", args: { backup: fakeBackup({ code: { stale: true } }) } },
  used: { caption: "the code already set up a device.", args: { backup: fakeBackup({ code: { state: "used" } }) } },
  removed: { caption: "the code was removed.", args: { backup: fakeBackup({ code: { state: "removed" } }) } },
  "avatar missing": { caption: "the file was saved without the picture.", args: { backup: fakeBackup({ avatar: "missing" }) } },
  "import no history": { caption: "the file had no history to bring in.", args: { backup: fakeBackup({ imported: { messages: 0, threads: 0 } }) } },
  "import skipped": { caption: "conversations that already had messages are skipped.", args: { backup: fakeBackup({ imported: { skipped: ["a"] } }) } },
  "other account": { caption: "a file of another account: erase this device first.", args: { backup: fakeBackup({ refuse: "wrong_account" }) } },
} satisfies Record<string, { caption: string; args: Partial<Args> }>;

export const States: Story = {
  ...statesStory(states, (args: Args) => <BackupSettings {...args} />),
  play: autoplay(async ({ canvasElement, args, globals }) => {
    const t = storyTranslator(globals.locale);
    const armed = inState(canvasElement, "armed");
    await expect(await armed.findByRole("button", { name: t("devices-recovery-code-remove") })).toBeVisible();
    await expect(inState(canvasElement, "no code").queryByRole("button", { name: t("devices-recovery-code-remove") })).toBeNull();
    const first = inState(canvasElement, "first download");
    await userEvent.click(first.getByRole("button", { name: t("backup-download") }));
    await expect(await first.findByText(t("devices-backup-save-code"))).toBeVisible();
    await userEvent.click(first.getByRole("button", { name: t("devices-backup-saved-it") }));
    await expect(await first.findByText(t("backup-downloaded"))).toBeVisible();
    await expect(await inState(canvasElement, "stale").findByText(t("backup-code-stale"))).toBeVisible();
    await expect(await inState(canvasElement, "used").findByText(t("backup-code-used"))).toBeVisible();
    await expect(await inState(canvasElement, "removed").findByText(t("backup-code-old-files"))).toBeVisible();
    const avatar = inState(canvasElement, "avatar missing");
    await userEvent.click(avatar.getByRole("button", { name: t("backup-download") }));
    await expect(await avatar.findByText(t("backup-avatar-missing"))).toBeVisible();
    const none = inState(canvasElement, "import no history");
    await importFile(none, t);
    await expect(await none.findByText(t("backup-no-history"))).toBeVisible();
    const skipped = inState(canvasElement, "import skipped");
    await importFile(skipped, t);
    await expect(await skipped.findByText(t("backup-skipped", { count: 1 }))).toBeVisible();
    const other = inState(canvasElement, "other account");
    await importFile(other, t);
    await waitFor(() => expect(other.getByRole("alert")).toHaveTextContent(t("backup-wrong-account")));
    await userEvent.click(other.getByRole("button", { name: t("settings-danger-erase-action") }));
    await expect(args.onErase).toHaveBeenCalled();
  }),
};
