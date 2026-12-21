import {
  DeviceApproval, DeviceLink, DeviceSyncNotice, DeviceSyncStatus, FirstRun, PanelPopover,
  ProfileEditor, ProfileView, useT, type ProfileDraft,
} from "@freqhole/haruspex/solid/ui";
import { createSignal, Match, Show, Switch } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { Pane, Stage } from "../../_stage/stage";
import { approval, laptopPane, linkChallenge, linkCode, phonePane } from "../../components/devices/fixtures";
import { firstRunFixtures } from "../../components/first-run/fixtures";
import { accentOptions, profileDrafts } from "../../components/profile/fixtures";

const meta = {
  title: "Scenarios/Devices/Link and sync",
  parameters: {
    docs: { description: { story: "choose link on the phone, enter the displayed matching code on the laptop, and approve. edit the phone profile, then undo on the laptop. the QR is a demo; no link, verification or sync is performed." } },
    haruspex: { flow: "F14 / F16", previewOnly: true, needs: ["peer.deviceLink", "peer.deviceSync", "peer.setProfile"], milestone: "DEV1" },
  },
  args: {
    requireSecurityKey: false, onFirstRunAction: fn(), onNameChange: fn(), onLink: fn(), onEnterCode: fn(),
    onApproval: fn(), onSelect: fn(), onRetry: fn(), onFieldChange: fn(), onSave: fn(), onUndo: fn(),
  },
  render: args => {
    const [step, setStep] = createSignal<"choice" | "code" | "waiting" | "security-key" | "approved" | "denied">("choice");
    const [entered, setEntered] = createSignal("");
    const [mismatch, setMismatch] = createSignal(false);
    const [profile, setProfile] = createSignal<ProfileDraft>(profileDrafts.filled);
    const [draft, setDraft] = createSignal<ProfileDraft>(profileDrafts.filled);
    const [previous, setPrevious] = createSignal<ProfileDraft>();
    const t = useT();
    const approvalStatus = () => {
      const current = step();
      if (current === "waiting") return "pending" as const;
      if (current !== "choice" && current !== "code") return current;
    };
    return (
      <Stage ariaLabel="one identity on two devices">
        <Pane name={laptopPane}>
          <PanelPopover ariaLabel="laptop inbox" tabs={[{ id: "requests", label: t("inbox-tab-requests") }]} selected="requests" onSelect={args.onSelect}>
            <Switch>
              <Match when={step() === "choice"}><p>no device link request yet.</p></Match>
              <Match when={step() === "code"}>
                <form class="hx-flow" onSubmit={event => {
                  event.preventDefault();
                  args.onEnterCode();
                  const matches = entered().trim() === linkChallenge.code;
                  setMismatch(!matches);
                  if (matches) setStep("waiting");
                }}>
                  <label>matching code from your phone
                    <input value={entered()} onInput={event => setEntered(event.currentTarget.value)} inputMode="numeric" required />
                  </label>
                  <Show when={mismatch()}><p role="alert">that code doesn't match the phone.</p></Show>
                  <button type="submit" class="hx-button hx-button--primary">review link request</button>
                </form>
              </Match>
              <Match when={approvalStatus()}>{status => (
                <DeviceApproval model={{ ...approval, status: status() }}
                  onAction={action => {
                    args.onApproval(action);
                    if (action === "deny") setStep("denied");
                    else setStep(action === "approve" && args.requireSecurityKey ? "security-key" : "approved");
                  }} />
              )}</Match>
            </Switch>
          </PanelPopover>
          <Show when={step() === "approved"}>
            <DeviceSyncStatus model={{ status: "up-to-date", lastSync: "just now" }} />
            <Show when={previous()}>{saved => (
              <DeviceSyncNotice notice={{ device: "phone", field: "your profile", canUndo: true }} onUndo={() => {
                args.onUndo();
                setProfile(saved());
                setDraft(saved());
                setPrevious(undefined);
              }} />
            )}</Show>
            <ProfileView profile={profile()} />
          </Show>
        </Pane>
        <Pane name={phonePane}>
          <Switch>
            <Match when={step() === "choice"}>
              <FirstRun model={firstRunFixtures.choice} onAction={args.onFirstRunAction} onNameChange={args.onNameChange}
                onLink={() => { args.onLink(); setStep("code"); }} />
            </Match>
            <Match when={step() === "approved"}>
              <DeviceLink model={{ status: "approved" }} onRetry={args.onRetry} />
              <ProfileEditor draft={draft()} accentOptions={accentOptions} saveDisabled={profile() === draft()} onFieldChange={(field, value) => {
                args.onFieldChange(field, value);
                setDraft(current => ({ ...current, [field]: value }));
              }} onSave={() => {
                args.onSave();
                setPrevious(profile());
                setProfile(draft());
              }} />
            </Match>
            <Match when={step() !== "choice"}>
              <DeviceLink model={step() === "denied" ? { status: "denied" } : { ...linkCode, status: step() === "code" ? "code" : "waiting" }}
                onRetry={() => { args.onRetry(); setEntered(""); setMismatch(false); setStep("code"); }} />
            </Match>
          </Switch>
        </Pane>
      </Stage>
    );
  },
} satisfies Meta<Pick<Parameters<typeof ProfileEditor>[0], "onFieldChange" | "onSave"> & {
  requireSecurityKey: boolean;
  onFirstRunAction: Parameters<typeof FirstRun>[0]["onAction"];
  onNameChange: Parameters<typeof FirstRun>[0]["onNameChange"];
  onLink: () => void;
  onEnterCode: () => void;
  onApproval: Parameters<typeof DeviceApproval>[0]["onAction"];
  onSelect: Parameters<typeof PanelPopover>[0]["onSelect"];
  onRetry: () => void;
  onUndo: () => void;
}>;

export default meta;
type Story = StoryObj<typeof meta>;
export const LinkThenEdit: Story = {};
export const WithSecurityKey: Story = { args: { requireSecurityKey: true } };
