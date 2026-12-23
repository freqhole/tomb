import { createBootstrap, type BootstrapPorts } from "@freqhole/haruspex/peer/bootstrap";
import { createBootstrapTestPorts, createMemoryBootstrapStore } from "@freqhole/haruspex/testing";
import { DeviceLink, FirstRunFlow, SocialPanel, useT } from "@freqhole/haruspex/solid/ui";
import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { Pane, Stage } from "../../_stage/stage";
import { storyTranslator } from "../../_support/pseudo";

type TestPorts = ReturnType<typeof createBootstrapTestPorts>;
type CastAddress = Parameters<typeof createBootstrapTestPorts>[0];
type TestMaterial = NonNullable<Awaited<ReturnType<TestPorts["ports"]["store"]["find"]>>>;
type TestPeer = Awaited<ReturnType<TestPorts["ports"]["start"]>>;
type TestDeviceLink = Extract<Awaited<ReturnType<TestPeer["devices"]["linkNewDevice"]>>, { ok: true }>["value"];
type FlowBootstrap = Parameters<typeof FirstRunFlow>[0]["bootstrap"];

type StorySetup = {
  bootstrap: FlowBootstrap;
  generateCalls: () => number;
};

function makeEmpty(address: CastAddress): StorySetup {
  const { ports } = createBootstrapTestPorts(address);
  let generateCalls = 0;
  const generate = async () => {
    generateCalls++;
    return ports.generate();
  };
  const bootstrap = createBootstrap({ ...ports, generate } as unknown as BootstrapPorts<CastAddress>);
  return { bootstrap: bootstrap as unknown as FlowBootstrap, generateCalls: () => generateCalls };
}

async function createExistingMaterial(): Promise<{
  material: TestMaterial;
  peer: TestPeer;
  network: TestPorts["network"];
}> {
  const existing = createBootstrapTestPorts("nancy");
  const bootstrap = createBootstrap(existing.ports as unknown as BootstrapPorts<CastAddress>);
  await bootstrap.open();
  await bootstrap.createIdentity({ name: "nancy" });
  const state = bootstrap.state();
  const material = await existing.ports.store.find();
  if (state.phase !== "ready" || !material) throw new Error("could not create the existing identity");
  return { material, peer: state.peer as unknown as TestPeer, network: existing.network };
}

async function makeExistingIdentityScenario() {
  const { material, peer } = await createExistingMaterial();
  await peer.close();
  let generateCalls = 0;
  const generate = async () => {
    generateCalls++;
    throw new Error("create must not generate a key");
  };
  const store = createMemoryBootstrapStore<CastAddress>(material);
  let lookupCount = 0;
  const storeWithExistingAfterOpen: typeof store = {
    async find() {
      return lookupCount++ === 0 ? undefined : store.find();
    },
    async createIfAbsent(value) {
      return store.createIfAbsent(value);
    },
  };
  const { ports } = createBootstrapTestPorts("nancy.phone", { store: storeWithExistingAfterOpen });
  return {
    bootstrap: createBootstrap({ ...ports, generate } as unknown as BootstrapPorts<CastAddress>) as unknown as FlowBootstrap,
    generateCalls: () => generateCalls,
    store: storeWithExistingAfterOpen,
    material,
  };
}

async function makeLinkScenario() {
  const { peer: existingPeer, network } = await createExistingMaterial();
  const { ports } = createBootstrapTestPorts("nancy.phone", { network });
  let generateCalls = 0;
  const generate = async () => {
    generateCalls++;
    return ports.generate();
  };
  const bootstrap = createBootstrap({ ...ports, generate } as unknown as BootstrapPorts<CastAddress>);
  return { bootstrap: bootstrap as unknown as FlowBootstrap, generateCalls: () => generateCalls, existingPeer };
}

async function expectPanelReady(canvasElement: HTMLElement) {
  await waitFor(() => expect(canvasElement.querySelector(".hx-panel-toolbar__button")).not.toBeNull());
}

async function makeReadyScenario() {
  const setup = makeEmpty("nancy");
  await setup.bootstrap.open();
  await setup.bootstrap.createIdentity({ name: "nancy" });
  return setup;
}

function FlowPane(props: { bootstrap: FlowBootstrap }) {
  onCleanup(() => {
    const state = props.bootstrap.state();
    if (state.phase === "ready" && "close" in state.peer && typeof state.peer.close === "function") void state.peer.close();
  });
  const t = useT();
  return (
    <Stage ariaLabel={t("first-run-story-stage")}>
      <Pane name={t("first-run-story-device")}>
        <FirstRunFlow bootstrap={props.bootstrap}>{peer => <SocialPanel peer={peer} />}</FirstRunFlow>
      </Pane>
    </Stage>
  );
}

function ExistingDevicePane(props: { peer: TestPeer }) {
  const t = useT();
  const [offer, setOffer] = createSignal("");
  const [link, setLink] = createSignal<TestDeviceLink>();
  const [words, setWords] = createSignal<readonly string[]>([]);
  const [phase, setPhase] = createSignal("");

  createEffect(() => {
    const current = link();
    if (!current) return;
    const update = () => {
      setPhase(current.state().phase);
      setWords(current.words() ?? []);
    };
    update();
    onCleanup(current.subscribe(update));
  });

  onCleanup(() => {
    const current = link();
    current?.cancel();
    void props.peer.close();
  });

  const start = async () => {
    const result = await props.peer.devices.linkNewDevice(offer());
    if (!result.ok) throw new Error(`existing device could not open the link: ${result.reason}`);
    setLink(result.value);
  };

  return (
    <Pane name={t("first-run-story-existing-device")}>
      <section aria-label={t("first-run-story-existing-device")}>
        <label>
          {t("first-run-story-offer-label")}
          <input value={offer()} onInput={event => setOffer(event.currentTarget.value)} />
        </label>
        <button type="button" onClick={() => { void start(); }}>{t("first-run-story-link-device")}</button>
        <Show when={link() && phase() === "comparing_code"}>
          <DeviceLink
            model={{ status: "compare", words: words() }}
            onRetry={() => link()?.cancel()}
            onConfirm={accepted => link()?.confirm(accepted)}
          />
        </Show>
        <Show when={link() && phase() !== "comparing_code"}>
          <p role="status">{t("devices-link-waiting")}</p>
        </Show>
      </section>
    </Pane>
  );
}

function LinkStage(props: { bootstrap: FlowBootstrap; existingPeer: TestPeer }) {
  const t = useT();
  onCleanup(() => {
    const state = props.bootstrap.state();
    if (state.phase === "ready" && "close" in state.peer && typeof state.peer.close === "function") void state.peer.close();
  });
  return (
    <Stage ariaLabel={t("first-run-story-stage")}>
      <Pane name={t("first-run-story-device")}>
        <FirstRunFlow bootstrap={props.bootstrap}>{peer => <SocialPanel peer={peer} />}</FirstRunFlow>
      </Pane>
      <ExistingDevicePane peer={props.existingPeer} />
    </Stage>
  );
}

const meta = {
  title: "Scenarios/First run/Identity setup",
  parameters: { haruspex: { flow: "F1" } },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const EmptyApp: Story = {
  loaders: [() => makeEmpty("nancy")],
  render: (_args, { loaded }) => <FlowPane bootstrap={(loaded as StorySetup).bootstrap} />,
  play: async ({ canvasElement, loaded, globals }) => {
    const t = storyTranslator(globals.locale);
    const setup = loaded as StorySetup;
    await expect(setup.generateCalls()).toBe(0);
    await expect(within(canvasElement).getByRole("button", { name: t("first-run-action-create") })).toBeVisible();
    await expect(setup.generateCalls()).toBe(0);
    await userEvent.click(within(canvasElement).getByRole("button", { name: t("first-run-action-create") }));
    await expect(within(canvasElement).getByRole("heading", { name: t("first-run-presence-title") })).toBeVisible();
    await expect(setup.generateCalls()).toBe(0);
  },
};

export const Choosing: Story = {
  loaders: [() => makeEmpty("nancy")],
  render: (_args, { loaded }) => <FlowPane bootstrap={(loaded as StorySetup).bootstrap} />,
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    await userEvent.click(within(canvasElement).getByRole("button", { name: t("first-run-action-create") }));
    await expect(within(canvasElement).getByRole("heading", { name: t("first-run-presence-title") })).toBeVisible();
  },
};

export const CreatingWithValidationError: Story = {
  loaders: [() => makeEmpty("nancy")],
  render: (_args, { loaded }) => <FlowPane bootstrap={(loaded as StorySetup).bootstrap} />,
  play: async ({ canvasElement, loaded, globals }) => {
    const t = storyTranslator(globals.locale);
    const setup = loaded as StorySetup;
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: t("first-run-action-create") }));
    await userEvent.click(canvas.getByRole("button", { name: t("first-run-action-confirm-presence") }));
    const confirm = canvas.getByRole("button", { name: t("first-run-action-confirm-name") });
    await expect(confirm).toBeDisabled();
    const name = canvas.getByRole("textbox", { name: t("first-run-label-name") });
    await userEvent.type(name, "n");
    await userEvent.clear(name);
    await expect(canvas.getByRole("alert")).toHaveTextContent(t("first-run-error-invalid-name"));
    await expect(setup.generateCalls()).toBe(0);
    await userEvent.type(name, "nancy");
    await userEvent.click(confirm);
    await expectPanelReady(canvasElement);
    await expect(setup.generateCalls()).toBe(1);
  },
};

export const ConnectingAnExistingDevice: Story = {
  loaders: [makeLinkScenario],
  render: (_args, { loaded }) => {
    const scenario = loaded as Awaited<ReturnType<typeof makeLinkScenario>>;
    return <LinkStage bootstrap={scenario.bootstrap} existingPeer={scenario.existingPeer} />;
  },
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: t("first-run-link-existing") }));
    const panes = canvasElement.querySelectorAll<HTMLElement>(".sb-stage-pane");
    if (panes.length !== 2) throw new Error("expected the new and existing device panes");
    const device = within(panes[0]);
    const existing = within(panes[1]);
    await device.findByRole("button", { name: t("devices-link-copy") });
    const offerText = panes[0].querySelector(".hx-peer-key code")?.textContent;
    if (!offerText) throw new Error("missing generated link offer");
    await userEvent.type(existing.getByRole("textbox", { name: t("first-run-story-offer-label") }), offerText);
    await userEvent.click(existing.getByRole("button", { name: t("first-run-story-link-device") }));
    const words = await existing.findByText(/.+/u, { selector: "code.hx-device-code" });
    await expect(words).toBeVisible();
    await device.findByRole("button", { name: t("devices-link-words-match") });
    await expect(device.getByText(words.textContent ?? "")).toBeVisible();
    await userEvent.click(existing.getByRole("button", { name: t("devices-link-words-match") }));
    await userEvent.click(device.getByRole("button", { name: t("devices-link-words-match") }));
    await expectPanelReady(canvasElement);
  },
};

export const CancelConnecting: Story = {
  loaders: [() => makeEmpty("nancy.phone")],
  render: (_args, { loaded }) => <FlowPane bootstrap={(loaded as StorySetup).bootstrap} />,
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: t("first-run-link-existing") }));
    await userEvent.click(await canvas.findByRole("button", { name: t("devices-link-cancel") }));
    await expect(await canvas.findByRole("button", { name: t("first-run-action-create") })).toBeVisible();
  },
};

export const IdentityAlreadyExistsHere: Story = {
  loaders: [makeExistingIdentityScenario],
  render: (_args, { loaded }) => <FlowPane bootstrap={(loaded as Awaited<ReturnType<typeof makeExistingIdentityScenario>>).bootstrap} />,
  play: async ({ canvasElement, loaded, globals }) => {
    const t = storyTranslator(globals.locale);
    const scenario = loaded as Awaited<ReturnType<typeof makeExistingIdentityScenario>>;
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: t("first-run-action-create") }));
    await userEvent.click(canvas.getByRole("button", { name: t("first-run-action-confirm-presence") }));
    await userEvent.type(canvas.getByRole("textbox", { name: t("first-run-label-name") }), "nancy phone");
    await userEvent.click(canvas.getByRole("button", { name: t("first-run-action-confirm-name") }));
    await expect(canvas.getByRole("alert")).toHaveTextContent(t("first-run-error-identity-exists"));
    await expect(scenario.generateCalls()).toBe(0);
    await expect(await scenario.store.find()).toEqual(scenario.material);
    await userEvent.click(canvas.getByRole("button", { name: t("first-run-action-open-existing") }));
    await expectPanelReady(canvasElement);
  },
};

export const ReadyPanel: Story = {
  loaders: [makeReadyScenario],
  render: (_args, { loaded }) => <FlowPane bootstrap={(loaded as StorySetup).bootstrap} />,
  play: async ({ canvasElement }) => {
    await expectPanelReady(canvasElement);
  },
};
