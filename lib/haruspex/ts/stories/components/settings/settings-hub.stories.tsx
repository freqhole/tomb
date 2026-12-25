import { SettingsHub, type SettingsHubProps, type SettingsHubScreen } from "@freqhole/haruspex/solid/ui";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { confirmationWord, consequences } from "./fixtures";

type SettingsModeProps = Extract<SettingsHubProps, { mode?: "settings" }>;

const security: NonNullable<SettingsModeProps["security"]> = {
  devices: [
    { id: "this-device", name: "nancy's laptop", kind: "this-device", active: true, current: true },
    { id: "phone", name: "nancy's phone", kind: "phone", active: true },
  ],
  onLinkDevice: () => {},
  onRename: () => {},
  onReplaceKey: () => {},
  onRemove: () => {},
  onLostOrStolen: () => {},
  onAddSecurityKey: () => {},
};

function SettingsDemo(props: {
  initialScreen?: SettingsHubScreen;
  initialReachability?: "everyone" | "friends" | "nobody";
  locked?: boolean;
  firstRun?: boolean;
}) {
  const [screen, setScreen] = createSignal<SettingsHubScreen | null>(props.initialScreen ?? null);
  const [reachability, setReachability] = createSignal<"everyone" | "friends" | "nobody">(props.initialReachability ?? "friends");
  const [presence, setPresence] = createSignal<"everyone" | "friends" | "nobody">("friends");
  const [requests, setRequests] = createSignal<"allowed" | "not_allowed">("allowed");
  const [firstRunQuestion, setFirstRunQuestion] = createSignal<"presence" | "requests">("presence");
  const [relays, setRelays] = createSignal([
    { id: "relay-one", label: "city relay", mayDeliverRequests: true },
    { id: "relay-two", label: "family relay", mayDeliverRequests: false },
  ]);
  const [confirmOpen, setConfirmOpen] = createSignal(false);
  const [typed, setTyped] = createSignal("");
  const [destroying, setDestroying] = createSignal(false);
  return props.firstRun
    ? <FirstRunDemo
        reachability={{ value: reachability(), onChange: setReachability }}
        presence={{ value: presence(), onChange: setPresence }}
        requests={{ value: requests(), onChange: setRequests }}
        onLinkDevice={() => {}}
        connections={{
          relays: relays(),
          onRelayChange: (id, mayDeliverRequests) => setRelays(values =>
            values.map(relay => relay.id === id ? { ...relay, mayDeliverRequests } : relay)),
        }}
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
        onLinkDevice={() => {}}
        connections={{
          relays: relays(),
          onRelayChange: (id, mayDeliverRequests) => setRelays(values =>
            values.map(relay => relay.id === id ? { ...relay, mayDeliverRequests } : relay)),
        }}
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
  connections: NonNullable<SettingsModeProps["connections"]>;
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
      connections={props.connections}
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
    haruspex: { flow: "settings", previewOnly: true, needs: ["peer.settings"] },
  },
} satisfies Meta;

export default meta;
type Story = StoryObj;

export const Home: Story = {
  render: () => <SettingsDemo />,
};

export const Search: Story = {
  render: () => <SettingsDemo />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const search = canvas.getByRole("searchbox", { name: "search settings" });
    await userEvent.type(search, "online");
    await expect(canvas.getByRole("button", { name: /who can see me online/ })).toBeVisible();
    await expect(canvas.queryByRole("button", { name: /security/ })).toBeNull();
    await userEvent.type(search, "zzz");
    await expect(canvas.getByText("no settings match")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "clear search" }));
    await expect(canvas.getByRole("button", { name: /security/ })).toBeVisible();
  },
};

export const NobodyOnThisDevice: Story = {
  render: () => <SettingsDemo initialReachability="nobody" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("note")).toHaveTextContent("this device is not answering anyone");
    await expect(canvas.getByRole("button", { name: /friend requests/ })).toBeDisabled();
  },
};

export const LockedRows: Story = {
  render: () => <SettingsDemo locked />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const presence = canvas.getByRole("button", { name: /who can see me online/ });
    await expect(presence).toHaveTextContent("managed by the app");
    await userEvent.click(presence);
    await expect(canvas.getByRole("note")).toHaveTextContent(/locked by this app:.*managed by the app/);
    await expect(canvas.getByRole("radio", { name: /everyone/ })).toBeDisabled();
  },
};

export const Reachability: Story = { render: () => <SettingsDemo initialScreen="reachability" /> };
export const Presence: Story = { render: () => <SettingsDemo initialScreen="presence" /> };
export const FriendRequests: Story = { render: () => <SettingsDemo initialScreen="requests" /> };

export const FriendRequestsNotAllowed: Story = {
  render: () => <SettingsDemo initialScreen="requests" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("radio", { name: /not allowed/ }));
    await expect(canvas.getByRole("radio", { name: /not allowed/ })).toBeChecked();
  },
};

export const ConnectionsPreview: Story = {
  render: () => <SettingsDemo initialScreen="connections" />,
  parameters: { haruspex: { flow: "settings", previewOnly: true, needs: ["peer.relayList", "peer.relayPolicy"] } },
};

export const SecurityAndDevices: Story = {
  render: () => <SettingsDemo initialScreen="security" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText("nancy's laptop")).toBeVisible();
    await expect(canvas.getByText("nancy's phone")).toBeVisible();
  },
};

export const BackupPreview: Story = {
  render: () => <SettingsDemo initialScreen="backup" />,
  parameters: { haruspex: { flow: "settings", previewOnly: true, needs: ["peer.backupExport"] } },
};

export const EraseThisDevice: Story = {
  render: () => <SettingsDemo initialScreen="erase" />,
  parameters: { haruspex: { flow: "settings", previewOnly: true, needs: ["peer.destroyIdentity"] } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "destroy identity…" }));
    await userEvent.type(canvas.getByRole("textbox"), confirmationWord);
    await expect(canvas.getByRole("button", { name: "destroy identity and data" })).toBeEnabled();
  },
};

export const FirstRunQuestions: Story = {
  render: () => <SettingsDemo firstRun />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("heading", { name: "who can see me online" })).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "continue" }));
    await expect(canvas.getByRole("heading", { name: "friend requests" })).toBeVisible();
    await expect(canvas.getByText("question 2 of 2")).toBeVisible();
  },
};

export const KeyboardOnlyPath: Story = {
  render: () => <SettingsDemo />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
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
  },
};
