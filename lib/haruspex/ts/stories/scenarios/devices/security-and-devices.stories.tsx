import { createSignal, Match, onCleanup, Show, Switch } from "solid-js";
import {
  AddSecurityKeyFlow,
  DeviceLink,
  DeviceNameStep,
  DeviceRemovalFlow,
  FirstRunFlow,
  FriendDeviceNotice,
  KeyRotationPicker,
  LostDeviceFlow,
  ProtectAccountChecklist,
  RotationStatusCard,
  SocialPanel,
  useT,
  type RotationInterval,
  type SecurityDeviceItem,
} from "@freqhole/haruspex/solid/ui";
import { buildWorld, castWorld, createMemoryBootstrapStore, createSeqIds, personaSchema, startPersona } from "@freqhole/haruspex/testing";
import { createBootstrap, type BootstrapMaterial, type BootstrapPorts } from "@freqhole/haruspex/peer/bootstrap";
import { createPeer, createPeerSocialSnapshot } from "@freqhole/haruspex/peer";
import { ed25519Signer, type P2PIdentity } from "@freqhole/haruspex/identity";
import { createMemorySocialStore } from "@freqhole/haruspex/social";
import { nodeIdFromPeerKey } from "@freqhole/haruspex/transport";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { Pane, Stage } from "../../_stage/stage";
import { setNancyAvatar } from "../../_data/cast";
import { storyTranslator } from "../../_support/pseudo";
import { DeviceManagementScenario } from "./device-management-scenario";

const panelNames = ["nancy"] as const;
type PanelWorld = ReturnType<typeof buildWorld>;
type FlowBootstrap = Parameters<typeof FirstRunFlow>[0]["bootstrap"];

function createWelcomeWorld() {
  const names = ["nancy", "sluggo", "fritzi", "rollo"] as const;
  const world = buildWorld(names);
  const ids = createSeqIds("welcome-local-user");
  const ports = {
    store: createMemoryBootstrapStore<P2PIdentity>(), clock: world.clock, ids,
    async generate() {
      const secret_key = crypto.getRandomValues(new Uint8Array(32));
      const signer = ed25519Signer(secret_key);
      const node_id = nodeIdFromPeerKey(signer.key);
      if (!node_id) throw new Error("could not create the local peer node id");
      return { key: { secret_key, node_id, created_at: world.clock.now() }, signer };
    },
    async start(material: BootstrapMaterial<P2PIdentity>) {
      const signer = ed25519Signer(material.key.secret_key);
      return createPeer({
        identity: {
          key: material.identity,
          card: {
            displayName: material.kind === "created" ? material.profile.name : "",
            bio: material.kind === "created" ? (material.profile.bio ?? "") : "",
          },
        },
        store: createMemorySocialStore(createPeerSocialSnapshot(material.identity)),
        transport: world.network.transportFor(signer.key),
        signer, clock: world.clock, ids,
        reachability: material.kind === "created" ? material.profile.settings?.reachability : undefined,
        presence: material.kind === "created" && material.profile.settings?.presenceAudience
          ? { audience: material.profile.settings.presenceAudience } : undefined,
      });
    },
    exclusive: <T,>(run: () => Promise<T>) => run(),
  } satisfies BootstrapPorts<P2PIdentity>;
  const bootstrap = createBootstrap(ports);
  const personas = names.map(name => startPersona(
    world.peers[name], personaSchema.parse(castWorld.personas[name]), world.clock, createSeqIds(`persona-${name}`),
  ));
  return { ...world, bootstrap, personas };
}

async function closeWelcomeWorld(world: ReturnType<typeof createWelcomeWorld>) {
  try {
    await Promise.all(world.personas.map(persona => persona.close()));
  } finally {
    const state = world.bootstrap.state();
    await Promise.all([
      ...(state.phase === "ready" ? [state.peer.close()] : []),
      ...Object.values(world.peers).map(peer => peer.close()),
    ]);
  }
}

const sampleDevices: SecurityDeviceItem[] = [
  { id: "laptop", name: "nancy laptop", kind: "this-device", active: true, current: true },
  { id: "phone", name: "nancy phone", kind: "phone", active: true, lastSeen: "today" },
  { id: "key", name: "security key", kind: "security-key", active: true },
];

function SecurityPanelStory(props: { peer: PanelWorld["peers"]["nancy"] }) {
  const t = useT();
  const [devices, setDevices] = createSignal<SecurityDeviceItem[]>(sampleDevices);
  const [hasSecurityKey, setHasSecurityKey] = createSignal(true);
  const security = () => ({
    devices: devices(),
    protection: { hasSecondDevice: devices().length > 1, hasSecurityKey: hasSecurityKey() },
    onLinkDevice: () => undefined,
    onRename: (id: string, name: string) => setDevices(current => current.map(device => device.id === id ? { ...device, name } : device)),
    onReplaceKey: () => undefined,
    onRemove: (id: string) => setDevices(current => current.filter(device => device.id !== id)),
    onLostOrStolen: () => undefined,
    onAddSecurityKey: () => setHasSecurityKey(true),
  });
  return (
    <Stage ariaLabel={t("settings-title")}>
      <Pane cast="nancy" device="laptop">
        <SocialPanel peer={props.peer} security={security()} />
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
    </Stage>
  );
}

function LostOnlyDeviceStory() {
  const t = useT();
  return (
    <Stage ariaLabel={t("devices-lost-heading")}>
      <Pane cast="nancy" device="phone">
        <LostDeviceFlow devices={[{ id: "phone", name: "nancy phone" }]} selectedId="phone" step="select"
          hasOtherDevice={false} hasSecurityKey={false}
          onSelect={() => undefined} onContinue={() => undefined} onConfirm={() => undefined}
          onReplaceKeys={() => undefined} onAddDevice={() => undefined} onAddSecurityKey={() => undefined} />
      </Pane>
    </Stage>
  );
}

function RotationStory(props: { capped: boolean }) {
  const t = useT();
  const [interval, setInterval] = createSignal<RotationInterval>(props.capped ? "one-day" : "one-week");
  const [started, setStarted] = createSignal(false);
  const [finished, setFinished] = createSignal(false);
  return (
    <Stage ariaLabel={t("devices-rotation-heading")}>
      <Pane cast="nancy" device="laptop">
        <Show when={started() && !finished()}>
          <RotationStatusCard until="in one week" updated={3} total={5} onFinish={() => setFinished(true)} />
        </Show>
        <KeyRotationPicker value={interval()} maxOverlap={props.capped ? "one-day" : undefined}
          onChange={setInterval} onStart={() => setStarted(true)} />
      </Pane>
    </Stage>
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

function ProtectAccountStory(props: { world: ReturnType<typeof createWelcomeWorld> }) {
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
    onRename: () => undefined,
    onReplaceKey: () => undefined,
    onRemove: () => undefined,
    onLostOrStolen: () => undefined,
    onAddSecurityKey: addKey,
  });
  onCleanup(() => {
    void closeWelcomeWorld(props.world).catch(error => console.error("could not close first-run world", error));
  });
  return (
    <Stage ariaLabel={t("devices-protect-title")}>
      <Pane name={t("first-run-story-device")}>
        <FirstRunFlow bootstrap={props.world.bootstrap as unknown as FlowBootstrap}>{peer => (
          <div class="hx-flow">
            <SocialPanel peer={peer} security={security()} />
            <ProtectAccountChecklist context="first-run" hasSecondDevice={hasSecondDevice()} hasSecurityKey={hasSecurityKey()}
              onLinkDevice={addDevice} onAddSecurityKey={addKey} />
          </div>
        )}</FirstRunFlow>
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
};

export const DeviceManagementTest: Story = {
  ...DeviceManagement,
  tags: ["!dev"],
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "link a device" }));
    await userEvent.click(canvas.getByRole("button", { name: "the words match" }));
    await expect(canvas.getByRole("status")).toHaveTextContent("sample linking words match");
    await userEvent.click(canvas.getByRole("button", { name: /open .*phone/i }));
    await userEvent.click(canvas.getByRole("button", { name: /remove .*phone/i }));
    await userEvent.click(canvas.getByRole("button", { name: "confirm removal" }));
    await expect(canvas.getByRole("status")).toHaveTextContent("sample device was removed");
  },
};

export const SettingsSection: Story = {
  parameters: { haruspex: { flow: "F1", needs: ["peer.deviceRename", "peer.keyRotation", "peer.securityKeys", "peer.emergencyRemoval"] } },
  loaders: [async () => {
    const world = buildWorld(panelNames);
    try {
      await setNancyAvatar(world.peers.nancy);
      return { world };
    } catch (error) {
      await world.peers.nancy.close();
      throw error;
    }
  }],
  render: (_args, { loaded }) => <SecurityPanelStory peer={(loaded.world as PanelWorld).peers.nancy} />,
  play: async context => {
    const t = storyTranslator(context.globals.locale);
    const canvas = within(context.canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: /nancy/ }));
    await userEvent.click(canvas.getByRole("tab", { name: t("settings-title") }));
    await userEvent.click(canvas.getByRole("button", { name: new RegExp(`^${t("settings-hub-security")}`) }));
    const security = await canvas.findByRole("region", { name: t("settings-section-security") });
    await expect(within(security).getByText(t("devices-security-key-capability"))).toBeVisible();
    const phone = within(security).getByText("nancy phone").closest("li")!;
    await userEvent.click(within(phone).getByText(t("devices-actions")));
    await userEvent.click(within(phone).getByRole("button", { name: t("devices-rename") }));
    const input = within(security).getByRole("textbox", { name: t("devices-name-label") });
    await userEvent.clear(input);
    await userEvent.type(input, "phone for travel");
    await userEvent.click(within(phone).getByRole("button", { name: t("devices-save-name") }));
    await expect(within(security).getByText("phone for travel")).toBeVisible();
  },
};

export const LinkNewDevice: Story = {
  parameters: { haruspex: { flow: "F2" } },
  render: () => <LinkNewDeviceStory />,
  play: async context => {
    const t = storyTranslator(context.globals.locale);
    const canvas = within(context.canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: t("devices-link-words-match") }));
    const name = canvas.getByRole("textbox", { name: t("devices-name-label") });
    await expect(name).toHaveAttribute("maxlength", "64");
    await userEvent.type(name, "moss phone");
    await userEvent.click(canvas.getByRole("button", { name: t("devices-name-continue") }));
    await expect(canvas.getByText("moss phone")).toBeVisible();
  },
};

export const AddSecurityKey: Story = {
  parameters: { haruspex: { flow: "F3", needs: ["peer.securityKeys"] } },
  render: () => <AddSecurityKeyStory />,
  play: async context => {
    const t = storyTranslator(context.globals.locale);
    const canvas = within(context.canvasElement);
    await userEvent.type(canvas.getByRole("textbox", { name: t("devices-security-key-label") }), "laptop passkey");
    await userEvent.click(canvas.getByRole("button", { name: t("devices-security-key-start") }));
    await expect(canvas.getByRole("status")).toHaveTextContent(t("devices-security-key-prompt"));
    await userEvent.click(canvas.getByRole("button", { name: t("devices-security-key-finish") }));
    await expect(canvas.getByRole("status")).toHaveTextContent(t("devices-security-key-done"));
  },
};

export const RemoveDevice: Story = {
  parameters: { haruspex: { flow: "F4", needs: ["peer.emergencyRemoval", "peer.securityKeys"] } },
  render: () => <RemoveDeviceStory />,
  play: async context => {
    const t = storyTranslator(context.globals.locale);
    const canvas = within(context.canvasElement);
    await expect(canvas.getByText(t("devices-remove-explanation-copies"))).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: t("devices-remove-continue") }));
    await userEvent.click(canvas.getByRole("checkbox", { name: t("devices-remove-strong-confirm") }));
    await userEvent.click(canvas.getByRole("button", { name: t("devices-remove-security-key") }));
    await userEvent.click(canvas.getByRole("button", { name: t("devices-remove-security-key") }));
    await expect(canvas.getByRole("status")).toHaveTextContent(t("devices-remove-done"));
  },
};

export const LostOrStolen: Story = {
  parameters: { haruspex: { flow: "F5", needs: ["peer.emergencyRemoval", "peer.keyRotation"] } },
  render: () => <LostDeviceStory />,
  play: async context => {
    const t = storyTranslator(context.globals.locale);
    const canvas = within(context.canvasElement);
    await userEvent.click(canvas.getByRole("radio", { name: "nancy phone" }));
    await userEvent.click(canvas.getByRole("button", { name: t("devices-remove-continue") }));
    await userEvent.click(canvas.getByRole("button", { name: t("devices-remove-continue") }));
    await userEvent.click(canvas.getByRole("checkbox", { name: t("devices-lost-confirm-label") }));
    await userEvent.click(canvas.getByRole("button", { name: t("devices-lost-confirm") }));
    await expect(canvas.getByRole("status")).toHaveTextContent(t("devices-lost-done"));
    await userEvent.click(canvas.getByRole("button", { name: t("devices-lost-replace-keys") }));
    await expect(canvas.getByText(t("devices-rotation-urgent-detail"))).toBeVisible();
  },
};

export const LostOnlyDeviceNoKey: Story = {
  parameters: { haruspex: { flow: "F5", needs: ["peer.securityKeys"] } },
  render: () => <LostOnlyDeviceStory />,
  play: async context => {
    const t = storyTranslator(context.globals.locale);
    const canvas = within(context.canvasElement);
    await expect(canvas.getByRole("note")).toHaveTextContent(t("devices-lost-unrecoverable"));
    await expect(canvas.getByRole("button", { name: t("devices-link-device") })).toBeVisible();
    await expect(canvas.getByRole("button", { name: t("devices-add-security-key") })).toBeVisible();
  },
};

export const KeyReplacement: Story = {
  parameters: { haruspex: { flow: "F6", needs: ["peer.keyRotation"] } },
  render: () => <RotationStory capped={false} />,
  play: async context => {
    const t = storyTranslator(context.globals.locale);
    const canvas = within(context.canvasElement);
    await expect(canvas.getByRole("radio", { name: t("devices-rotation-one-week") })).toBeChecked();
    await userEvent.click(canvas.getByRole("button", { name: t("devices-rotation-start") }));
    await expect(canvas.getByRole("status")).toHaveTextContent(t("devices-rotation-status", { date: "in one week", updated: 3, total: 5 }));
    await userEvent.click(canvas.getByRole("button", { name: t("devices-rotation-finish") }));
    await expect(canvas.queryByRole("status")).not.toBeInTheDocument();
  },
};

export const CappedOverlap: Story = {
  parameters: { haruspex: { flow: "F6", needs: ["peer.keyRotation"] } },
  render: () => <RotationStory capped />,
  play: async context => {
    const t = storyTranslator(context.globals.locale);
    const canvas = within(context.canvasElement);
    await expect(canvas.getByText(t("devices-rotation-cap", { duration: t("devices-rotation-one-day") }))).toBeVisible();
    await expect(canvas.getByRole("radio", { name: t("devices-rotation-one-week") })).toBeDisabled();
    await expect(canvas.getByRole("radio", { name: t("devices-rotation-one-day") })).toBeChecked();
  },
};

export const FriendNotices: Story = {
  parameters: { haruspex: { flow: "F7" } },
  render: () => <FriendNoticeStory />,
  play: async context => {
    const t = storyTranslator(context.globals.locale);
    const canvas = within(context.canvasElement);
    await expect(canvas.getByText(t("devices-change-notice-replaced", { name: "sluggo" }))).toBeVisible();
    await expect(canvas.getByText(t("devices-change-notice-removed", { name: "rollo" }))).toBeVisible();
    await expect(canvas.getByText(t("devices-change-notice-urgent", { name: "nancy" }))).toBeVisible();
    await expect(canvas.queryByRole("button", { name: /sluggo/ })).not.toBeInTheDocument();
  },
};

export const ProtectAccount: Story = {
  parameters: { haruspex: { flow: "F8", needs: ["peer.securityKeys"] } },
  loaders: [async () => ({ world: createWelcomeWorld() })],
  render: (_args, { loaded }) => <ProtectAccountStory world={loaded.world as ReturnType<typeof createWelcomeWorld>} />,
  play: async context => {
    const t = storyTranslator(context.globals.locale);
    const canvas = within(context.canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: t("first-run-action-create") }));
    await userEvent.type(canvas.getByRole("textbox", { name: t("profile-name") }), "moss");
    await userEvent.click(canvas.getByRole("button", { name: t("first-run-action-confirm-name") }));
    await userEvent.click(canvas.getByRole("button", { name: t("first-run-action-confirm-presence") }));
    const paneHeading = await canvas.findByRole("heading", { name: t("first-run-story-device") });
    const firstRunPane = within(paneHeading.closest(".sb-stage-pane")!);
    const firstRunChecklist = firstRunPane.getByRole("region", { name: t("devices-protect-title") });
    await expect(firstRunChecklist).toBeVisible();
    await userEvent.click(within(firstRunChecklist).getByRole("button", { name: t("devices-link-device") }));
    await expect(within(firstRunChecklist).getByText(t("devices-protect-device-done"))).toBeVisible();

    await userEvent.click(canvas.getByRole("button", { name: /moss/ }));
    await userEvent.click(canvas.getByRole("tab", { name: new RegExp(`^${t("settings-title")}\\b`) }));
    await userEvent.click(canvas.getByRole("button", { name: new RegExp(`^${t("settings-hub-security")}`) }));
    const security = await canvas.findByRole("region", { name: t("settings-section-security") });
    const settingsChecklist = within(security).getByRole("region", { name: t("devices-protect-title") });
    await userEvent.click(within(settingsChecklist).getByRole("button", { name: t("devices-add-security-key") }));
    await expect(within(security).queryByRole("region", { name: t("devices-protect-title") })).not.toBeInTheDocument();
    await expect(firstRunPane.queryByRole("region", { name: t("devices-protect-title") })).not.toBeInTheDocument();
  },
};
