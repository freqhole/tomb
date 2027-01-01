import { FirstRun, useT, type FirstRunModel, type FirstRunProps } from "@freqhole/haruspex/solid/ui";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn } from "storybook/test";
import { Pane, Stage } from "../../_stage/stage";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";
import { inState, statesStory } from "../../_support/states";
import { firstRunFixtures as fixtures, usedSmallBackup } from "./fixtures";

type RefusalKey = "code-invalid" | "file-unreadable" | "code-unsupported" | "rules-too-new" | "no-longer-works" | "already-used";
type DemoArgs = FirstRunProps & { refusal?: RefusalKey | "exists" };

/** a refused file or code, worded through the catalog like the flow does. */
function RestoreDemo(args: DemoArgs) {
  const t = useT();
  const refusal = args.refusal;
  if (!refusal) return <FirstRunDemo {...args} />;
  const detail = refusal === "exists" ? t("first-run-restore-exists") : t(`first-run-refused-${refusal}`);
  return <FirstRunDemo {...args} model={{ step: "restore", status: { status: "restore-failed", detail }, link: refusal === "already-used" }} />;
}

function FirstRunDemo(args: FirstRunProps) {
  const t = useT();
  const [model, setModel] = createSignal<FirstRunModel>(args.model);
  const update = (step: FirstRunModel["step"], change: object) => {
    if (model().step === step) setModel(current => ({ ...current, ...change }) as FirstRunModel);
  };
  return (
    <Stage ariaLabel={t("first-run-story-stage")}>
      <Pane name={t("first-run-choice-title")}>
        <FirstRun {...args} model={model()} onAudienceChange={audience => {
          args.onAudienceChange?.(audience);
          update("presence", { audience });
        }} onRequestsChange={requests => {
          args.onRequestsChange?.(requests);
          update("presence", { requests });
        }} onProfileChange={(field, value) => {
          args.onProfileChange?.(field, value);
          update("name", { [field]: value });
        }} onNameChange={name => {
          args.onNameChange(name);
          update("name", { name });
        }} />
      </Pane>
    </Stage>
  );
}

const meta = {
  title: "Components/First run/Identity setup",
  component: FirstRun,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F1" } },
  args: { model: fixtures.welcome, onNameChange: fn(), onProfileChange: fn(), onAudienceChange: fn(), onRequestsChange: fn(), onAction: fn() },
  render: FirstRunDemo,
} satisfies Meta<typeof FirstRun>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  play: autoplay(async ({ canvasElement }) => {
    const body = canvasElement.querySelector(".sb-stage-pane")?.querySelector<HTMLElement>("[data-screen-body]");
    await expect(body).not.toBeNull();
    await expect(Number.parseFloat(getComputedStyle(body!).paddingInlineStart)).toBeGreaterThan(0);
  }),
};

const refused = (refusal: RefusalKey) => ({ caption: `the file or code was refused (${refusal}); the person can try again.`, args: { refusal, onLink: fn() } });

const states = {
  welcome: { caption: "the first screen.", args: {} },
  "create identity": { caption: "choose to create an identity.", args: { model: fixtures.choice } },
  "link existing": { caption: "with a link handler, the choice also offers linking an existing device.", args: { model: fixtures.choice, onLink: fn() } },
  "link or restore": { caption: "with restore available, the choice asks to link another device first, then offers a backup file.", args: { model: fixtures.choice, onLink: fn(), onOpenBackup: fn() } },
  "pending invite": { caption: "opened from an invite on a device with no identity: create or link, then the invite comes back.", args: { model: fixtures.choice, onLink: fn(), invite: { from: "nancy", to: "freqhole" } } },
  checking: { caption: "checking for an identity on this device.", args: { model: fixtures.checking } },
  creating: { caption: "the identity is being created.", args: { model: fixtures.creating } },
  "name identity": { caption: "name and profile for the new identity.", args: { model: fixtures.name } },
  presence: { caption: "who sees you online and who may send requests.", args: { model: fixtures.presence } },
  fresh: { caption: "a fresh identity is ready.", args: { model: fixtures.fresh } },
  "backup reminder": { caption: "a reminder to make a recovery backup.", args: { model: fixtures.backup } },
  "restore file": { caption: "choose a backup file and enter, paste or scan the recovery code.", args: { model: fixtures.restore, onOpenBackup: fn() } },
  "restore opening": { caption: "the file is being opened; nothing is written yet.", args: { model: { step: "restore", status: { status: "restoring" } } } },
  "refused: code-invalid": refused("code-invalid"),
  "refused: file-unreadable": refused("file-unreadable"),
  "refused: code-unsupported": refused("code-unsupported"),
  "refused: rules-too-new": refused("rules-too-new"),
  "refused: no-longer-works": refused("no-longer-works"),
  "refused: already-used": refused("already-used"),
  "restore on a set-up device": { caption: "this device already has an account: erase it first.", args: { refusal: "exists" } },
  review: { caption: "what the backup holds, the one-device warning and what restoring does.", args: { model: fixtures.review } },
  "review used small": { caption: "a small backup with no chat history, whose code already set up a device.", args: { model: usedSmallBackup } },
  restoring: { caption: "restoring from a backup.", args: { model: fixtures.restoring } },
  error: { caption: "setup failed; the message says why.", args: { model: fixtures.error } },
  done: { caption: "setup is done.", args: { model: fixtures.done } },
} satisfies Record<string, { caption: string; args: Partial<DemoArgs> }>;

export const States: Story = {
  ...statesStory(states, RestoreDemo),
  play: autoplay(async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const choice = inState(canvasElement, "link or restore");
    await expect(choice.getByText(t("first-run-link-first"))).toBeVisible();
    await expect(choice.getByRole("button", { name: t("first-run-action-restore") })).toBeVisible();
    const form = inState(canvasElement, "restore file");
    await expect(form.getByLabelText(t("devices-backup-file"))).toBeRequired();
    await expect(form.getByLabelText(t("devices-backup-code"))).toBeRequired();
    await expect(inState(canvasElement, "restore opening").getByRole("status")).toHaveTextContent(t("devices-backup-opening"));
    for (const refusal of ["code-invalid", "file-unreadable", "code-unsupported", "rules-too-new", "no-longer-works"] as const) {
      const state = inState(canvasElement, `refused: ${refusal}`);
      await expect(state.getByRole("alert")).toHaveTextContent(t(`first-run-refused-${refusal}`));
      await expect(state.queryByRole("button", { name: t("first-run-link-existing") })).toBeNull();
    }
    const used = inState(canvasElement, "refused: already-used");
    await expect(used.getByRole("alert")).toHaveTextContent(t("first-run-refused-already-used"));
    await expect(used.getByRole("button", { name: t("first-run-link-existing") })).toBeVisible();
    await expect(inState(canvasElement, "restore on a set-up device").getByRole("alert")).toHaveTextContent(t("first-run-restore-exists"));
    const review = inState(canvasElement, "review");
    await expect(review.getByText(t("first-run-review-detail"))).toBeVisible();
    await expect(review.getByText(t("first-run-review-one-device"))).toBeVisible();
    await expect(review.queryByText(t("backup-no-history"))).toBeNull();
    await expect(review.getByRole("button", { name: t("first-run-action-confirm-restore") })).toBeVisible();
    const small = inState(canvasElement, "review used small");
    await expect(small.getByText(t("backup-no-history"))).toBeVisible();
    await expect(small.getByText(t("first-run-review-used"))).toBeVisible();
  }),
};
