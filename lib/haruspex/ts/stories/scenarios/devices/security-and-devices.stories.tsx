import { createSignal, Match, Show, Switch } from "solid-js";
import {
  AddSecurityKeyFlow,
  DeviceLink,
  DeviceNameStep,
  DeviceRemovalFlow,
  FriendDeviceNotice,
  KeyRotationPicker,
  LostDeviceFlow,
  ProtectAccountChecklist,
  RotationStatusCard,
  SecurityDevicesSection,
  useT,
  type RotationInterval,
  type SecurityDeviceIcon,
  type SecurityDeviceItem,
} from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { Pane, Stage } from "../../_stage/stage";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";
import { DeviceManagementScenario } from "./device-management-scenario";

const sampleDevices: SecurityDeviceItem[] = [
  { id: "laptop", name: "nancy laptop", kind: "this-device", active: true, current: true },
  { id: "phone", name: "nancy phone", kind: "phone", active: true, lastSeen: "today" },
  { id: "key", name: "security key", kind: "security-key", active: true },
];

function SecurityPanelStory() {
  const t = useT();
  const [devices, setDevices] = createSignal<SecurityDeviceItem[]>(sampleDevices);
  const [hasSecurityKey, setHasSecurityKey] = createSignal(true);
  const security = () => ({
    devices: devices(),
    protection: { hasSecondDevice: devices().length > 1, hasSecurityKey: hasSecurityKey() },
    onLinkDevice: () => undefined,
    onEdit: (id: string, change: { name?: string; icon?: SecurityDeviceIcon }) => setDevices(current => current.map(device => device.id !== id ? device : {
      ...device, icon: change.icon ?? device.icon,
      name: change.name === undefined ? device.name : change.name || sampleDevices.find(sample => sample.id === id)!.name,
    })),
    onReplaceKey: () => undefined,
    onRemove: (id: string) => setDevices(current => current.filter(device => device.id !== id)),
    onLostOrStolen: () => undefined,
    onAddSecurityKey: () => setHasSecurityKey(true),
  });
  return (
    <Stage ariaLabel={t("settings-title")}>
      <Pane cast="nancy" device="laptop">
        <SecurityDevicesSection {...security()} />
      </Pane>
    </Stage>
  );
}

function LinkNewDeviceStory() {
  const t = useT();
  const [step, setStep] = createSignal<"compare" | "name" | "done">("compare");
  const [name, setName] = createSignal("");
  const [savedName, setSavedName] = createSignal("");
  return (
    <Stage ariaLabel={t("devices-link-existing")}>
      <Pane cast="nancy" device="phone">
        <Switch>
          <Match when={step() === "compare"}>
            <DeviceLink model={{ status: "compare", words: ["parrot", "ocean", "garden", "bluebird"] }} onRetry={() => undefined}
              onConfirm={ok => setStep(ok ? "name" : "done")} />
          </Match>
          <Match when={step() === "name"}>
            <DeviceNameStep value={name()} defaultName="phone" onChange={setName}
              onSave={value => { setSavedName(value ?? "phone"); setStep("done"); }} />
          </Match>
          <Match when={step() === "done"}><output>{savedName()}</output></Match>
        </Switch>
      </Pane>
    </Stage>
  );
}

function AddSecurityKeyStory() {
  const [step, setStep] = createSignal<"label" | "prompt" | "done">("label");
  const [label, setLabel] = createSignal("");
  return (
    <Stage ariaLabel={useT()("devices-security-key-heading")}>
      <Pane cast="nancy" device="laptop">
        <AddSecurityKeyFlow label={label()} step={step()} onLabelChange={setLabel}
          onStart={() => setStep("prompt")} onFinish={() => setStep("done")} />
      </Pane>
    </Stage>
  );
}

function RemoveDeviceStory() {
  const [step, setStep] = createSignal<"explain" | "confirm" | "security-key" | "done">("explain");
  return (
    <Stage ariaLabel={useT()("devices-remove-explanation-heading")}>
      <Pane cast="nancy" device="laptop">
        <DeviceRemovalFlow deviceName="nancy phone" step={step()} hasSecurityKey
          onContinue={() => setStep("confirm")}
          onRequestSecurityKey={() => setStep("security-key")}
          onConfirm={() => setStep("done")}
          onCancel={() => setStep("explain")} />
      </Pane>
    </Stage>
  );
}

function LostDeviceStory() {
  const t = useT();
  const [step, setStep] = createSignal<"select" | "summary" | "confirm" | "done" | "rotate">("select");
  const [selectedId, setSelectedId] = createSignal<string>();
  const [interval, setInterval] = createSignal<RotationInterval>("one-week");
  return (
    <Stage ariaLabel={t("devices-lost-heading")}>
      <Pane cast="nancy" device="laptop">
        <Switch>
          <Match when={step() === "rotate"}>
            <KeyRotationPicker value={interval()} urgent onChange={setInterval} onStart={() => undefined} />
          </Match>
          <Match when={step() !== "rotate"}>
            <LostDeviceFlow
              devices={[{ id: "phone", name: "nancy phone" }, { id: "tablet", name: "nancy tablet" }]}
              selectedId={selectedId()} step={step() as "select" | "summary" | "confirm" | "done"}
              hasOtherDevice hasSecurityKey
              onSelect={setSelectedId}
              onContinue={() => setStep(current => current === "select" ? "summary" : "confirm")}
              onConfirm={() => setStep("done")}
              onReplaceKeys={() => setStep("rotate")}
              onAddDevice={() => undefined}
              onAddSecurityKey={() => undefined}
            />
          </Match>
        </Switch>
      </Pane>
      <Pane cast="nancy" device="phone">
        <LostDeviceFlow devices={[{ id: "phone", name: "nancy phone" }]} selectedId="phone" step="select"
          hasOtherDevice={false} hasSecurityKey={false}
          onSelect={() => undefined} onContinue={() => undefined} onConfirm={() => undefined}
          onReplaceKeys={() => undefined} onAddDevice={() => undefined} onAddSecurityKey={() => undefined} />
      </Pane>
    </Stage>
  );
}

function RotationPane(props: { capped: boolean }) {
  const [interval, setInterval] = createSignal<RotationInterval>(props.capped ? "one-day" : "one-week");
  const [started, setStarted] = createSignal(false);
  const [finished, setFinished] = createSignal(false);
  return (
    <Pane cast={props.capped ? "sluggo" : "nancy"} device="laptop">
      <Show when={started() && !finished()}>
        <RotationStatusCard until="in one week" updated={3} total={5} onFinish={() => setFinished(true)} />
      </Show>
      <KeyRotationPicker value={interval()} maxOverlap={props.capped ? "one-day" : undefined}
        onChange={setInterval} onStart={() => setStarted(true)} />
    </Pane>
  );
}

function FriendNoticeStory() {
  const t = useT();
  return (
    <Stage ariaLabel={t("friends-list-title")}>
      <Pane cast="nancy" device="laptop">
        <section class="hx-flow" aria-label={t("friends-list-title")}>
          <h2>{t("friends-list-title")}</h2>
          <ul class="hx-flow__list">
            <li class="hx-flow__row"><strong>sluggo</strong><FriendDeviceNotice name="sluggo" change="replaced" /></li>
            <li class="hx-flow__row"><strong>rollo</strong><FriendDeviceNotice name="rollo" change="removed" /></li>
          </ul>
        </section>
      </Pane>
      <Pane cast="sluggo" device="phone">
        <section class="hx-flow" aria-label={t("friends-list-title")}>
          <h2>{t("friends-list-title")}</h2>
          <ul class="hx-flow__list">
            <li class="hx-flow__row"><strong>nancy</strong><FriendDeviceNotice name="nancy" change="urgent" /></li>
          </ul>
        </section>
      </Pane>
    </Stage>
  );
}

function ProtectAccountStory() {
  const t = useT();
  const [hasSecondDevice, setHasSecondDevice] = createSignal(false);
  const [hasSecurityKey, setHasSecurityKey] = createSignal(false);
  const [devices, setDevices] = createSignal<SecurityDeviceItem[]>([
    { id: "laptop", name: "moss laptop", kind: "this-device", active: true, current: true },
  ]);
  const addDevice = () => {
    setHasSecondDevice(true);
    setDevices(current => current.some(device => device.id === "phone") ? current : [...current, {
      id: "phone", name: "moss phone", kind: "phone", active: true,
    }]);
  };
  const addKey = () => {
    setHasSecurityKey(true);
    setDevices(current => current.some(device => device.id === "key") ? current : [...current, {
      id: "key", name: "moss security key", kind: "security-key", active: true,
    }]);
  };
  const security = () => ({
    devices: devices(),
    protection: { hasSecondDevice: hasSecondDevice(), hasSecurityKey: hasSecurityKey() },
    onLinkDevice: addDevice,
    onEdit: () => undefined,
    onReplaceKey: () => undefined,
    onRemove: () => undefined,
    onLostOrStolen: () => undefined,
    onAddSecurityKey: addKey,
  });
  return (
    <Stage ariaLabel={t("devices-protect-title")}>
      <Pane name={t("first-run-story-device")}>
        <ProtectAccountChecklist context="first-run" hasSecondDevice={hasSecondDevice()} hasSecurityKey={hasSecurityKey()}
          onLinkDevice={addDevice} onAddSecurityKey={addKey} />
      </Pane>
      <Pane name={t("settings-hub-security")}>
        <SecurityDevicesSection {...security()} />
      </Pane>
    </Stage>
  );
}

const meta = {
  title: "Scenarios/Devices/Security and devices",
  parameters: { haruspex: {} },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const DeviceManagement: Story = {
  parameters: { haruspex: { flow: "F16" } },
  render: () => {
    const [status, setStatus] = createSignal("the sample is ready.");
    return (
      <Stage ariaLabel="device management preview">
        <Pane cast="nancy">
          <DeviceManagementScenario onStatus={setStatus} />
          <p role="status">{status()}</p>
        </Pane>
      </Stage>
    );
  },
  play: autoplay(async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "link a device" }));
    await userEvent.click(canvas.getByRole("button", { name: "the words match" }));
    await expect(canvas.getByRole("status")).toHaveTextContent("sample linking words match");
    await userEvent.click(canvas.getByRole("button", { name: /open .*phone/i }));
    await userEvent.click(canvas.getByRole("button", { name: /remove .*phone/i }));
    await userEvent.click(canvas.getByRole("button", { name: "confirm removal" }));
    await expect(canvas.getByRole("status")).toHaveTextContent("sample device was removed");
  }),
};

export const SettingsSection: Story = {
  parameters: { haruspex: { flow: "F1", needs: ["peer.deviceRename", "peer.keyRotation", "peer.securityKeys", "peer.emergencyRemoval"] } },
  render: () => <SecurityPanelStory />,
  play: autoplay(async context => {
    const t = storyTranslator(context.globals.locale);
    const canvas = within(context.canvasElement);
    const security = await canvas.findByRole("region", { name: t("settings-section-security") });
    const open = (name: string) => userEvent.click(within(security).getByRole("button", { name: t("devices-open-device", { name }) }));
    const back = () => userEvent.click(canvas.getByRole("button", { name: t("devices-back") }));
    await open("nancy phone");
    const input = within(security).getByRole("textbox", { name: t("devices-name-label") });
    await userEvent.clear(input);
    await userEvent.type(input, "phone for travel");
    await userEvent.click(within(security).getByRole("button", { name: /device icon/ }));
    await userEvent.click(await within(document.body).findByRole("menuitem", { name: t("devices-icon-tablet") }));
    await expect(await within(security).findByRole("heading", { name: /phone for travel/ })).toBeVisible();
    await expect(within(security).getByRole("button", { name: /device icon: .*tablet/ })).toBeVisible();
    for (const action of ["devices-remove", "devices-lost-or-stolen", "devices-replace-key"] as const) {
      await expect(within(security).getByRole("button", { name: t(action) })).toBeVisible();
    }
    await back();
    await open("security key");
    await expect(within(security).getByText(t("devices-security-key-capability"))).toBeVisible();
    await back();
    await expect(within(security).getByRole("button", { name: /phone for travel/ })).toBeVisible();
  }),
};

export const LinkNewDevice: Story = {
  parameters: { haruspex: { flow: "F2" } },
  render: () => <LinkNewDeviceStory />,
  play: autoplay(async context => {
    const t = storyTranslator(context.globals.locale);
    const canvas = within(context.canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: t("devices-link-words-match") }));
    const name = canvas.getByRole("textbox", { name: t("devices-name-label") });
    await expect(name).toHaveAttribute("maxlength", "64");
    await userEvent.type(name, "moss phone");
    await userEvent.click(canvas.getByRole("button", { name: t("devices-name-continue") }));
    await expect(canvas.getByText("moss phone")).toBeVisible();
  }),
};

export const AddSecurityKey: Story = {
  parameters: { haruspex: { flow: "F3", needs: ["peer.securityKeys"] } },
  render: () => <AddSecurityKeyStory />,
  play: autoplay(async context => {
    const t = storyTranslator(context.globals.locale);
    const canvas = within(context.canvasElement);
    await userEvent.type(canvas.getByRole("textbox", { name: t("devices-security-key-label") }), "laptop passkey");
    await userEvent.click(canvas.getByRole("button", { name: t("devices-security-key-start") }));
    await expect(canvas.getByRole("status")).toHaveTextContent(t("devices-security-key-prompt"));
    await userEvent.click(canvas.getByRole("button", { name: t("devices-security-key-finish") }));
    await expect(canvas.getByRole("status")).toHaveTextContent(t("devices-security-key-done"));
  }),
};

export const RemoveDevice: Story = {
  parameters: { haruspex: { flow: "F4", needs: ["peer.emergencyRemoval", "peer.securityKeys"] } },
  render: () => <RemoveDeviceStory />,
  play: autoplay(async context => {
    const t = storyTranslator(context.globals.locale);
    const canvas = within(context.canvasElement);
    await expect(canvas.getByText(t("devices-remove-explanation-copies"))).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: t("devices-remove-continue") }));
    await userEvent.click(canvas.getByRole("checkbox", { name: t("devices-confirm-understood") }));
    await userEvent.click(canvas.getByRole("button", { name: t("devices-remove-security-key") }));
    await userEvent.click(canvas.getByRole("button", { name: t("devices-remove-security-key") }));
    await expect(canvas.getByRole("status")).toHaveTextContent(t("devices-remove-done"));
  }),
};

export const LostOrStolen: Story = {
  parameters: { haruspex: { flow: "F5", needs: ["peer.emergencyRemoval", "peer.keyRotation", "peer.securityKeys"] } },
  render: () => <LostDeviceStory />,
  play: autoplay(async context => {
    const t = storyTranslator(context.globals.locale);
    const [laptop, phone] = Array.from(context.canvasElement.querySelectorAll<HTMLElement>(".sb-stage-pane"));
    // the only device, with no security key: nothing can recover it, so the flow offers both.
    const only = within(phone);
    await expect(only.getByRole("note")).toHaveTextContent(t("devices-lost-unrecoverable"));
    await expect(only.getByRole("button", { name: t("devices-link-device") })).toBeVisible();
    await expect(only.getByRole("button", { name: t("devices-add-security-key") })).toBeVisible();
    const canvas = within(laptop);
    await userEvent.click(canvas.getByRole("radio", { name: "nancy phone" }));
    await userEvent.click(canvas.getByRole("button", { name: t("devices-remove-continue") }));
    await userEvent.click(canvas.getByRole("button", { name: t("devices-remove-continue") }));
    await userEvent.click(canvas.getByRole("checkbox", { name: t("devices-confirm-understood") }));
    await userEvent.click(canvas.getByRole("button", { name: t("devices-lost-confirm") }));
    await expect(canvas.getByRole("status")).toHaveTextContent(t("devices-lost-done"));
    await userEvent.click(canvas.getByRole("button", { name: t("devices-lost-replace-keys") }));
    await expect(canvas.getByText(t("devices-rotation-urgent-detail"))).toBeVisible();
  }),
};

export const KeyReplacement: Story = {
  parameters: { haruspex: { flow: "F6", needs: ["peer.keyRotation"] } },
  render: () => {
    const t = useT();
    return <Stage ariaLabel={t("devices-rotation-heading")}><RotationPane capped={false} /><RotationPane capped /></Stage>;
  },
  play: autoplay(async context => {
    const t = storyTranslator(context.globals.locale);
    const [open, capped] = Array.from(context.canvasElement.querySelectorAll<HTMLElement>(".sb-stage-pane"), pane => within(pane));
    await expect(open.getByRole("radio", { name: t("devices-rotation-one-week") })).toBeChecked();
    await userEvent.click(open.getByRole("button", { name: t("devices-rotation-start") }));
    await expect(open.getByRole("status")).toHaveTextContent(t("devices-rotation-status", { date: "in one week", updated: 3, total: 5 }));
    await userEvent.click(open.getByRole("button", { name: t("devices-rotation-finish") }));
    await expect(open.queryByRole("status")).not.toBeInTheDocument();
    await expect(capped.getByText(t("devices-rotation-cap", { duration: t("devices-rotation-one-day") }))).toBeVisible();
    await expect(capped.getByRole("radio", { name: t("devices-rotation-one-week") })).toBeDisabled();
    await expect(capped.getByRole("radio", { name: t("devices-rotation-one-day") })).toBeChecked();
  }),
};

export const FriendNotices: Story = {
  parameters: { haruspex: { flow: "F7" } },
  render: () => <FriendNoticeStory />,
  play: autoplay(async context => {
    const t = storyTranslator(context.globals.locale);
    const canvas = within(context.canvasElement);
    await expect(canvas.getByText(t("devices-change-notice-replaced", { name: "sluggo" }))).toBeVisible();
    await expect(canvas.getByText(t("devices-change-notice-removed", { name: "rollo" }))).toBeVisible();
    await expect(canvas.getByText(t("devices-change-notice-urgent", { name: "nancy" }))).toBeVisible();
    await expect(canvas.queryByRole("button", { name: /sluggo/ })).not.toBeInTheDocument();
  }),
};

export const ProtectAccount: Story = {
  parameters: { haruspex: { flow: "F8", needs: ["peer.securityKeys"] } },
  render: () => <ProtectAccountStory />,
  play: autoplay(async context => {
    const t = storyTranslator(context.globals.locale);
    const canvas = within(context.canvasElement);
    const paneHeading = await canvas.findByRole("heading", { name: t("first-run-story-device") });
    const firstRunPane = within(paneHeading.closest(".sb-stage-pane")!);
    const firstRunChecklist = firstRunPane.getByRole("region", { name: t("devices-protect-title") });
    await expect(firstRunChecklist).toBeVisible();
    await userEvent.click(within(firstRunChecklist).getByRole("button", { name: t("devices-link-device") }));
    await expect(within(firstRunChecklist).getByText(t("devices-protect-device-done"))).toBeVisible();

    const security = await canvas.findByRole("region", { name: t("settings-section-security") });
    const settingsChecklist = within(security).getByRole("region", { name: t("devices-protect-title") });
    await userEvent.click(within(settingsChecklist).getByRole("button", { name: t("devices-add-security-key") }));
    await expect(within(security).queryByRole("region", { name: t("devices-protect-title") })).not.toBeInTheDocument();
    await expect(firstRunPane.queryByRole("region", { name: t("devices-protect-title") })).not.toBeInTheDocument();
  }),
};
