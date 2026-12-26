import { createBootstrap, type BootstrapPorts } from "@freqhole/haruspex/peer/bootstrap";
import { PROFILE_AVATAR_MAX_BYTES, PROFILE_BIO_MAX_CHARS, PROFILE_BIO_MAX_LINES } from "@freqhole/haruspex/social";
import { createBootstrapTestPorts, createMemoryBootstrapStore } from "@freqhole/haruspex/testing";
import { FirstRunFlow, SocialPanel, useT, Workspace } from "@freqhole/haruspex/solid/ui";
import { createSignal, onCleanup } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fireEvent, userEvent, waitFor, within } from "storybook/test";
import { Pane, Stage } from "../../_stage/stage";
import { setNancyAvatar } from "../../_data/cast";
import { storyTranslator } from "../../_support/pseudo";
import { PanelSetup } from "./panel-setup";
import { createExistingMaterial, ExistingDevicePane, makeLinkScenario } from "./link-scenario";

type TestPorts = ReturnType<typeof createBootstrapTestPorts>;
type CastAddress = Parameters<typeof createBootstrapTestPorts>[0];
type TestPeer = Awaited<ReturnType<TestPorts["ports"]["start"]>>;
type FlowBootstrap = Parameters<typeof FirstRunFlow>[0]["bootstrap"];

type StorySetup = {
  bootstrap: FlowBootstrap;
  generateCalls: () => number;
  store: TestPorts["ports"]["store"];
};

function makeEmpty(address: CastAddress): StorySetup {
  const { ports } = createBootstrapTestPorts(address);
  let generateCalls = 0;
  const generate = async () => {
    generateCalls++;
    return ports.generate();
  };
  const bootstrap = createBootstrap({ ...ports, generate } as unknown as BootstrapPorts<CastAddress>);
  return { bootstrap: bootstrap as unknown as FlowBootstrap, generateCalls: () => generateCalls, store: ports.store };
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

async function expectPanelReady(canvasElement: HTMLElement) {
  await waitFor(() => expect(canvasElement.querySelector(".hx-panel-toolbar__button")).not.toBeNull());
}

async function expectScreenPadding(panel: HTMLElement) {
  const body = panel.querySelector<HTMLElement>("[data-screen-body]");
  await expect(body).not.toBeNull();
  await expect(Number.parseFloat(getComputedStyle(body!).paddingInlineStart)).toBeGreaterThan(0);
}

async function makeReadyScenario() {
  const setup = makeEmpty("nancy");
  await setup.bootstrap.open();
  await setup.bootstrap.createIdentity({ name: "nancy" });
  const state = setup.bootstrap.state();
  if (state.phase !== "ready") throw new Error("could not create nancy's sample identity");
  await setNancyAvatar(state.peer);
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

export const Panel: Story = {
  name: "identity setup from the panel",
  render: () => {
    const [open, setOpen] = createSignal(false);
    return (
      <Stage ariaLabel="identity setup from the social panel">
        <Pane cast="nancy">
          <PanelSetup open={open()} onOpenChange={setOpen} />
        </Pane>
      </Stage>
    );
  },
};

export const PanelTest: Story = {
  ...Panel,
  tags: ["!dev"],
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: /set up your identity/i }));
    await userEvent.click(await canvas.findByRole("button", { name: "create an identity" }));
    await userEvent.type(canvas.getByRole("textbox", { name: "display name" }), "nancy");
    await userEvent.click(canvas.getByRole("button", { name: "continue" }));
    await userEvent.click(canvas.getByRole("button", { name: "create identity" }));
    await expect(await canvas.findByRole("button", { name: /nancy.*panel/i })).toBeVisible();
  },
};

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
    await expect(within(canvasElement).getByRole("heading", { name: t("first-run-name-title") })).toBeVisible();
    await expect(setup.generateCalls()).toBe(0);
  },
};

export const Choosing: Story = {
  loaders: [() => makeEmpty("nancy")],
  render: (_args, { loaded }) => <FlowPane bootstrap={(loaded as StorySetup).bootstrap} />,
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    await userEvent.click(within(canvasElement).getByRole("button", { name: t("first-run-action-create") }));
    await expect(within(canvasElement).getByRole("heading", { name: t("first-run-name-title") })).toBeVisible();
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
    const confirm = canvas.getByRole("button", { name: t("first-run-action-confirm-name") });
    await expect(confirm).toBeDisabled();
    const name = canvas.getByRole("textbox", { name: t("profile-name") });
    const bio = canvas.getByRole("textbox", { name: t("profile-bio") });
    await userEvent.type(name, "n");
    await userEvent.clear(name);
    await expect(canvas.getByRole("alert")).toHaveTextContent(t("first-run-error-invalid-name"));
    await expect(setup.generateCalls()).toBe(0);
    await userEvent.type(name, "nancy");
    fireEvent.input(bio, { target: { value: "x".repeat(PROFILE_BIO_MAX_CHARS + 1) } });
    await expect(canvas.getByRole("alert")).toHaveTextContent(t("profile-error-bio-too-long"));
    await expect(confirm).toBeDisabled();
    fireEvent.input(bio, { target: { value: Array(PROFILE_BIO_MAX_LINES + 1).fill("x").join("\n") } });
    await expect(canvas.getByRole("alert")).toHaveTextContent(t("profile-error-bio-too-many-lines"));
    fireEvent.input(bio, { target: { value: "collects records" } });

    const file = canvas.getByLabelText(t("profile-avatar-choose"));
    await userEvent.upload(file, new File([new Uint8Array(PROFILE_AVATAR_MAX_BYTES + 1)], "too-large.png", { type: "image/png" }));
    await expect(canvas.getByRole("alert")).toHaveTextContent(t("profile-avatar-too-big", { maxKb: PROFILE_AVATAR_MAX_BYTES / 1024 }));
    await expect(confirm).toBeDisabled();
    const image = document.createElement("canvas");
    const png = await new Promise<Blob>(resolve => image.toBlob(blob => resolve(blob!)));
    await userEvent.upload(file, new File([png], "avatar.png", { type: "image/png" }));
    const preview = within(canvas.getByRole("group", { name: t("first-run-profile-preview") }));
    await expect(preview.getByText("nancy")).toBeVisible();
    await expect(preview.getByText("collects records")).toBeVisible();
    const avatar = preview.getByText("nancy").closest(".hx-person")?.querySelector<HTMLElement>(".hx-person__avatar");
    await waitFor(() => expect(avatar?.querySelector("img")?.src).toMatch(/^data:image\/webp;/u));
    const accent = canvas.getByRole("button", { name: t("profile-accent") });
    await userEvent.click(accent);
    await userEvent.click(canvas.getByRole("radio", { name: t("profile-accent-blue") }));
    const selected = avatar?.style.getPropertyValue("--hx-avatar-accent") ?? "";
    await expect(selected).toMatch(/^#[\da-f]{6}$/u);

    name.focus();
    await userEvent.keyboard("{Enter}");
    const allow = canvas.getByRole("radio", { name: t("first-run-requests-allowed") });
    await expect(allow).toBeChecked();
    await expect(canvas.getByRole("radio", { name: t("first-run-audience-friends") })).toBeChecked();
    await userEvent.tab();
    await expect(allow).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    const denied = canvas.getByRole("radio", { name: t("first-run-requests-not-allowed") });
    await expect(denied).toBeChecked();
    await expect(denied).toHaveFocus();
    await userEvent.tab();
    await userEvent.keyboard("{ArrowUp}");
    await expect(canvas.getByRole("radio", { name: t("first-run-audience-nobody") })).toBeChecked();
    await expect(setup.generateCalls()).toBe(0);
    // back leads the action row, so the confirm button is one more tab stop past it.
    await userEvent.tab();
    await expect(canvas.getByRole("button", { name: t("first-run-action-back") })).toHaveFocus();
    await userEvent.tab();
    await expect(canvas.getByRole("button", { name: t("first-run-action-confirm-presence") })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expectPanelReady(canvasElement);
    await expect(setup.generateCalls()).toBe(1);
    await expect(await setup.store.find()).toMatchObject({ profile: {
      name: "nancy", bio: "collects records", avatar: expect.stringMatching(/^data:image\/webp;/u), accent: Number.parseInt(selected.slice(1), 16),
      settings: { presenceAudience: "nobody", requests: "not_allowed" },
    } });
    const state = setup.bootstrap.state();
    if (state.phase !== "ready") throw new Error("expected the created peer");
    await expect(await state.peer.settings.get()).toMatchObject({ presence: "nobody", requests: "not_allowed", reachability: "friends" });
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
    const panes = canvasElement.querySelectorAll<HTMLElement>(".sb-stage-pane");
    if (panes.length !== 2) throw new Error("expected the new and existing device panes");
    await expectScreenPadding(panes[0]);
    await userEvent.click(canvas.getByRole("button", { name: t("first-run-link-existing") }));
    const device = within(panes[0]);
    const existing = within(panes[1]);
    await device.findByRole("button", { name: t("devices-link-copy") });
    await expectScreenPadding(panes[0]);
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
    await userEvent.type(canvas.getByRole("textbox", { name: t("profile-name") }), "nancy phone");
    await userEvent.click(canvas.getByRole("button", { name: t("first-run-action-confirm-name") }));
    await userEvent.click(canvas.getByRole("button", { name: t("first-run-action-confirm-presence") }));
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

// the flow as an app mounts it: filling a window of the given size.
function WindowFlow(props: { bootstrap: FlowBootstrap; width: number; height: number }) {
  onCleanup(() => {
    const state = props.bootstrap.state();
    if (state.phase === "ready" && "close" in state.peer && typeof state.peer.close === "function") void state.peer.close();
  });
  return (
    <div data-first-run-window style={{ "inline-size": `${props.width}px`, "block-size": `${props.height}px`, overflow: "hidden", background: "var(--hx-background)" }}>
      <FirstRunFlow bootstrap={props.bootstrap}>{peer => <Workspace peer={peer} />}</FirstRunFlow>
    </div>
  );
}

// walks choice, link, profile and privacy; narrow windows keep the plain screen, wide ones a centered card.
async function playWindow({ canvasElement, globals }: Parameters<NonNullable<Story["play"]>>[0], width: number) {
  const t = storyTranslator(globals.locale);
  const canvas = within(canvasElement);
  const host = canvasElement.querySelector<HTMLElement>("[data-first-run-window]")!;
  const wide = width >= 720;
  const expectLayout = async (maxWidth: number) => {
    // focus may scroll a window wider than the test viewport, so both rects are read together.
    const outer = host.getBoundingClientRect();
    const screen = host.querySelector<HTMLElement>(".hx-first-run")!.getBoundingClientRect();
    await expect(host.scrollWidth).toBe(host.clientWidth);
    if (!wide) {
      await expect(screen.width).toBe(outer.width);
      await expect(screen.top).toBe(outer.top);
      return;
    }
    await expect(screen.width).toBeLessThanOrEqual(maxWidth);
    await expect(screen.left - outer.left).toBeCloseTo(outer.right - screen.right, 0);
    if (screen.height < outer.height - 64) await expect(screen.top - outer.top).toBeCloseTo(outer.bottom - screen.bottom, 0);
  };
  await expect(host.getBoundingClientRect().width).toBe(width);
  await expectLayout(544);
  await userEvent.click(canvas.getByRole("button", { name: t("first-run-link-existing") }));
  await canvas.findByRole("button", { name: t("devices-link-cancel") });
  await expect(host.querySelector(".hx-first-run-frame")).toHaveAttribute("data-step", "linking");
  await expectLayout(544);
  await userEvent.click(canvas.getByRole("button", { name: t("devices-link-cancel") }));
  await userEvent.click(await canvas.findByRole("button", { name: t("first-run-action-create") }));
  const name = canvas.getByRole("textbox", { name: t("profile-name") });
  // the empty preview is a visible card with a "?" avatar, not a blank box.
  const emptyPreview = canvas.getByRole("group", { name: t("first-run-profile-preview") });
  await expect(emptyPreview).toBeVisible();
  await expect(emptyPreview.querySelector(".hx-person__avatar")).toHaveAttribute("data-glyph", "?");
  await expect(canvas.queryByText(t("first-run-name-detail"))).not.toBeInTheDocument();
  await expect(name).toHaveAttribute("title", t("first-run-name-detail"));
  await expect(name).toBeRequired();
  await expectLayout(736);
  const avatar = canvas.getByRole("group", { name: t("profile-avatar-label") }).getBoundingClientRect();
  const field = name.getBoundingClientRect();
  // wide: the avatar sits beside the name field; narrow: below the fields.
  if (wide) await expect(avatar.left).toBeGreaterThan(field.right);
  else await expect(avatar.top).toBeGreaterThan(field.bottom);
  const before = name.getBoundingClientRect().top;
  await userEvent.type(name, "nancy");
  const preview = canvas.getByRole("group", { name: t("first-run-profile-preview") }).getBoundingClientRect();
  await expect(preview.bottom).toBeLessThanOrEqual(name.getBoundingClientRect().top);
  await expect(emptyPreview.querySelector(".hx-person__avatar")).toHaveAttribute("data-glyph", "N");
  // the "?" card is as tall as the filled one, so the form does not shift when it fills in.
  await expect(name.getBoundingClientRect().top).toBe(before);
  await userEvent.click(canvas.getByRole("button", { name: t("first-run-action-confirm-name") }));
  await canvas.findByRole("radio", { name: t("first-run-audience-friends") });
  await expectLayout(544);
}

const windowStory = (width: number, height = 720): Story => ({
  name: `window / ${width}px`,
  loaders: [() => makeEmpty("nancy.phone")],
  render: (_args, { loaded }) => <WindowFlow bootstrap={(loaded as StorySetup).bootstrap} width={width} height={height} />,
  parameters: { haruspex: { flow: "F1", edgeToEdge: true } },
  play: context => playWindow(context, width),
});

export const Window360 = windowStory(360, 640);
export const Window720 = windowStory(720);
export const Window1280 = windowStory(1280, 800);
export const Window1920 = windowStory(1920, 1080);
