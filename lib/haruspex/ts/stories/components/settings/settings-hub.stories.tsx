import { createNotificationControls, SettingsHub, type SettingsHubProps, type SettingsHubScreen } from "@freqhole/haruspex/solid/ui";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";
import { inState, statesStory } from "../../_support/states";
import { confirmationWord, consequences } from "./fixtures";

type SettingsModeProps = Extract<SettingsHubProps, { mode?: "settings" }>;

const security: NonNullable<SettingsModeProps["security"]> = {
  devices: [
    { id: "this-device", name: "nancy's laptop", kind: "this-device", active: true, current: true },
    { id: "phone", name: "nancy's phone", kind: "phone", active: true },
  ],
  onLinkDevice: () => {},
  onEdit: () => {},
  onReplaceKey: () => {},
  onRemove: () => {},
  onLostOrStolen: () => {},
  onAddSecurityKey: () => {},
};

type SettingsDemoProps = {
  initialScreen?: SettingsHubScreen;
  initialReachability?: "everyone" | "friends" | "nobody";
  locked?: boolean;
  firstRun?: boolean;
};

function SettingsDemo(props: SettingsDemoProps) {
  const [screen, setScreen] = createSignal<SettingsHubScreen | null>(props.initialScreen ?? null);
  const [reachability, setReachability] = createSignal<"everyone" | "friends" | "nobody">(props.initialReachability ?? "friends");
  const [presence, setPresence] = createSignal<"everyone" | "friends" | "nobody">("friends");
  const [requests, setRequests] = createSignal<"allowed" | "not_allowed">("allowed");
  const [firstRunQuestion, setFirstRunQuestion] = createSignal<"presence" | "requests">("presence");
  const [confirmOpen, setConfirmOpen] = createSignal(false);
  const [typed, setTyped] = createSignal("");
  const [destroying, setDestroying] = createSignal(false);
  const notifications = createNotificationControls();
  return props.firstRun
    ? <FirstRunDemo
        reachability={{ value: reachability(), onChange: setReachability }}
        presence={{ value: presence(), onChange: setPresence }}
        requests={{ value: requests(), onChange: setRequests }}
        onLinkDevice={() => {}}
        security={security}
        danger={{
          confirmOpen: confirmOpen(),
          typed: typed(),
          confirmationWord,
          consequences,
          destroying: destroying(),
          onRequestDestroy: () => setConfirmOpen(true),
          onTypedChange: setTyped,
          onConfirmDestroy: () => setDestroying(true),
          onCancel: () => { setConfirmOpen(false); setTyped(""); },
        }}
        question={firstRunQuestion()}
        onContinue={() => setFirstRunQuestion("requests")}
        onBack={() => setFirstRunQuestion("presence")}
      />
    : <SettingsHub
        mode="settings"
        screen={screen()}
        onScreenChange={setScreen}
        reachability={{
          value: reachability(),
          onChange: setReachability,
          lockedReason: props.locked ? "managed by the app" : undefined,
        }}
        presence={{
          value: presence(),
          onChange: setPresence,
          lockedReason: props.locked ? "managed by the app" : undefined,
        }}
        requests={{ value: requests(), onChange: setRequests }}
        notifications={notifications}
        onLinkDevice={() => {}}
        security={security}
        danger={{
          confirmOpen: confirmOpen(),
          typed: typed(),
          confirmationWord,
          consequences,
          destroying: destroying(),
          onRequestDestroy: () => setConfirmOpen(true),
          onTypedChange: setTyped,
          onConfirmDestroy: () => setDestroying(true),
          onCancel: () => { setConfirmOpen(false); setTyped(""); },
        }}
      />;
}

function FirstRunDemo(props: {
  reachability: NonNullable<SettingsModeProps["reachability"]>;
  presence: NonNullable<SettingsModeProps["presence"]>;
  requests: NonNullable<SettingsModeProps["requests"]>;
  onLinkDevice: NonNullable<SettingsModeProps["onLinkDevice"]>;
  security: NonNullable<SettingsModeProps["security"]>;
  danger: NonNullable<SettingsModeProps["danger"]>;
  question: "presence" | "requests";
  onContinue: () => void;
  onBack: () => void;
}) {
  return (
    <SettingsHub
      reachability={props.reachability}
      presence={props.presence}
      requests={props.requests}
      onLinkDevice={props.onLinkDevice}
      security={props.security}
      danger={props.danger}
      mode="first-run"
      firstRunQuestion={props.question}
      onContinue={props.onContinue}
      onBack={props.onBack}
    />
  );
}

const meta = {
  title: "Components/Settings/Settings hub",
  parameters: {
    haruspex: { flow: "settings", needs: ["peer.settings", "peer.destroyIdentity"] },
  },
} satisfies Meta;

export default meta;
type Story = StoryObj;

// the home screen; search, the keyboard path and the notifications screen all respond in the preview.
export const Default: Story = {
  render: () => <SettingsDemo />,
  play: autoplay(async ({ canvasElement, globals }) => {
    const canvas = within(canvasElement), t = storyTranslator(globals.locale);
    // the search field comes first, then the rows.
    await userEvent.tab();
    await userEvent.tab();
    await userEvent.keyboard("{ArrowDown}{Enter}");
    await expect(canvas.getByRole("heading", { name: "who can see me online" })).toBeVisible();
    await userEvent.keyboard("{ArrowUp}{Enter}");
    await expect(canvas.getByRole("radio", { name: /everyone/ })).toBeChecked();
    await userEvent.keyboard("{Escape}");
    const presence = canvas.getByRole("button", { name: /who can see me online/ });
    await expect(presence).toHaveFocus();
    await expect(presence).toHaveTextContent("everyone");

    const search = canvas.getByRole("searchbox", { name: "search settings" });
    await userEvent.type(search, "online");
    await expect(canvas.getByRole("button", { name: /who can see me online/ })).toBeVisible();
    await expect(canvas.queryByRole("button", { name: /security/ })).toBeNull();
    await userEvent.type(search, "zzz");
    await expect(canvas.getByText("no settings match")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "clear search" }));
    await expect(canvas.getByRole("button", { name: /security/ })).toBeVisible();

    await userEvent.type(search, t("settings-notifications-title"));
    await userEvent.click(canvas.getByRole("button", { name: new RegExp(t("settings-notifications-title")) }));
    await expect(canvas.getByRole("heading", { name: t("settings-notifications-title") })).toBeVisible();
    await expect(canvas.getAllByRole("switch")).toHaveLength(5);
    await userEvent.keyboard("{Escape}");
    await expect(canvas.getByRole("button", { name: new RegExp(t("settings-notifications-title")) })).toHaveFocus();
  }),
};

const states = {
  "nobody on this device": {
    caption: "nobody can reach this device: a note says so and the friend requests row is disabled.",
    args: { initialReachability: "nobody" },
  },
  "locked rows": { caption: "rows an app has locked show its reason and their choices are disabled.", args: { locked: true } },
  reachability: { caption: "who can reach this device.", args: { initialScreen: "reachability" } },
  presence: { caption: "who can see me online.", args: { initialScreen: "presence" } },
  "friend requests": { caption: "whether friend requests are allowed.", args: { initialScreen: "requests" } },
  "security and devices": { caption: "the linked devices and security keys.", args: { initialScreen: "security" } },
  "erase this device": { caption: "the danger zone; destroy needs the typed word.", args: { initialScreen: "erase" } },
  "first run": { caption: "the first-run questions, one at a time.", args: { firstRun: true } },
} satisfies Record<string, { caption: string; args: SettingsDemoProps }>;

export const States: Story = {
  ...statesStory(states, (args: SettingsDemoProps) => <SettingsDemo {...args} />),
  play: autoplay(async ({ canvasElement }) => {
    const nobody = inState(canvasElement, "nobody on this device");
    await expect(nobody.getByRole("note")).toHaveTextContent("this device is not answering anyone");
    await expect(nobody.getByRole("button", { name: /friend requests/ })).toBeDisabled();

    const locked = inState(canvasElement, "locked rows");
    const presence = locked.getByRole("button", { name: /who can see me online/ });
    await expect(presence).toHaveTextContent("managed by the app");
    await userEvent.click(presence);
    await expect(locked.getByRole("note")).toHaveTextContent(/locked by this app:.*managed by the app/);
    await expect(locked.getByRole("radio", { name: /everyone/ })).toBeDisabled();

    const requests = inState(canvasElement, "friend requests");
    await userEvent.click(requests.getByRole("radio", { name: /not allowed/ }));
    await expect(requests.getByRole("radio", { name: /not allowed/ })).toBeChecked();

    const security = inState(canvasElement, "security and devices");
    await expect(security.getByText("nancy's laptop")).toBeVisible();
    await expect(security.getByText("nancy's phone")).toBeVisible();

    const erase = inState(canvasElement, "erase this device");
    await userEvent.click(erase.getByRole("button", { name: "destroy identity…" }));
    await userEvent.type(erase.getByRole("textbox"), confirmationWord);
    await expect(erase.getByRole("button", { name: "destroy identity and data" })).toBeEnabled();

    const firstRun = inState(canvasElement, "first run");
    await expect(firstRun.getByRole("heading", { name: "who can see me online" })).toBeVisible();
    await userEvent.click(firstRun.getByRole("button", { name: "continue" }));
    await expect(firstRun.getByRole("heading", { name: "friend requests" })).toBeVisible();
    await expect(firstRun.getByText("question 2 of 2")).toBeVisible();
  }),
};
