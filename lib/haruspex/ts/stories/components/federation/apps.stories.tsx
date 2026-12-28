import { AppDetail, type AppDetailActions, type AppRelayView, type AppView } from "@freqhole/haruspex/solid/ui";
import { createSignal, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { castNames, people } from "../../_data/cast";
import { createSampleAppDirectory } from "../../_data/apps/sample-apps";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";
import { inState, statesStory } from "../../_support/states";
import { Pane, Stage } from "../../_stage/stage";

interface AppDetailDemoProps {
  appId: string;
  onBack: () => void;
  bare?: boolean;
  /** relay settings layered over the sample app. */
  relay?: AppRelayView;
  relayUse?: AppView["relayUse"];
  /** flips the app's relay provider state live, over the state's own value. */
  provides?: boolean;
  onKnock?: NonNullable<AppDetailActions["onKnock"]>;
  onRelayUse?: NonNullable<AppDetailActions["onRelayUse"]>;
  onRelayHolding?: NonNullable<AppDetailActions["onRelayHolding"]>;
}

function AppDetailDemo(props: AppDetailDemoProps) {
  const directory = createSampleAppDirectory(name => people[name], castNames);
  const [open, setOpen] = createSignal(true);
  const [use, setUse] = createSignal(props.relayUse);
  const [holds, setHolds] = createSignal(props.relay?.holdsForMembers);
  const app = (): AppView | undefined => {
    const entry = directory.apps.find(current => current.id === props.appId);
    const relay = props.relay && { ...props.relay, provides: props.provides ?? props.relay.provides, holdsForMembers: holds() };
    return entry && relay ? { ...entry, relay, relayUse: use() } : entry;
  };
  const actions: AppDetailActions | undefined = props.bare ? undefined : {
    ...directory,
    onKnock: (appId, request) => {
      props.onKnock?.(appId, request);
      directory.onKnock?.(appId, request);
    },
    onRelayUse: (appId, use) => {
      setUse(use);
      props.onRelayUse?.(appId, use);
    },
    onRelayHolding: (appId, holdsForMembers) => {
      setHolds(holdsForMembers);
      props.onRelayHolding?.(appId, holdsForMembers);
    },
  };
  return (
    <Stage ariaLabel="app detail">
      <Pane cast="nancy" name={`${people.nancy.name} · app`}>
        <Show when={open()} fallback={<button type="button" class="hx-button hx-button--secondary" onClick={() => setOpen(true)}>reopen</button>}>
          <Show when={app()}>{current => (
            <AppDetail app={current()} actions={actions} username={people.nancy.name} selfId={people.nancy.id}
              onBack={() => { props.onBack(); setOpen(false); }} />
          )}</Show>
        </Show>
      </Pane>
    </Stage>
  );
}

const MIB = 1024 * 1024;

const meta = {
  title: "Components/Federation/Apps/App detail",
  component: AppDetailDemo,
  tags: ["autodocs"],
  parameters: {
    haruspex: { flow: "F8" },
    docs: { description: { component: "one app: what it is, whether you can get in, a request to get in when you cannot, and for its admins the pending requests, details and members." } },
  },
  args: { appId: "freqhole", onBack: fn(), onKnock: fn(), onRelayUse: fn(), onRelayHolding: fn() },
  render: args => <AppDetailDemo {...args} />,
} satisfies Meta<typeof AppDetailDemo>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  parameters: { docs: { description: { story: "an app nancy runs: approve a request, find a member, and edit its details." } } },
  play: autoplay(async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("heading", { name: "freqhole" })).toBeVisible();
    const requests = within(canvas.getByRole("region", { name: new RegExp(t("apps-requests")) }));
    const agnesCard = t("apps-knock-card", { name: "agnes", app: "freqhole" });
    // the requests and members load from the app's admin commands.
    const agnes = within(await requests.findByRole("article", { name: agnesCard }));
    await userEvent.click(agnes.getByRole("button", { name: t("apps-knock-approve") }));
    await waitFor(() => expect(requests.queryByRole("article", { name: agnesCard })).toBeNull());
    const members = within(canvas.getByRole("region", { name: new RegExp(t("apps-members")) }));
    await expect(await members.findByText("agnes")).toBeVisible();
    await userEvent.type(members.getByRole("searchbox"), "rol");
    await expect(members.queryByText("agnes")).toBeNull();
    await expect(members.getByText("rollo")).toBeVisible();

    await userEvent.click(canvas.getByRole("button", { name: t("apps-edit") }));
    // editing is its own screen: no requests or members around the form.
    await expect(canvas.queryByRole("region", { name: new RegExp(t("apps-members")) })).toBeNull();
    const name = canvas.getByRole("textbox", { name: t("apps-edit-name") });
    await userEvent.clear(name);
    await userEvent.type(name, "freqhole radio");
    await userEvent.click(canvas.getByRole("button", { name: t("apps-edit-save") }));
    await expect(await canvas.findByRole("heading", { name: "freqhole radio" })).toBeVisible();
    // the icon can be replaced but the app host cannot clear it, so no remove is offered.
    await userEvent.click(canvas.getByRole("button", { name: t("apps-edit") }));
    await expect(canvas.queryByRole("button", { name: t("apps-edit-icon-remove") })).toBeNull();
  }),
};


const states = {
  member: { caption: "an app nancy is a member of; no admin sections.", args: { appId: "skein" } },
  "request access": { caption: "an app nancy cannot get into yet; she asks with a message.", args: { appId: "playlistz" } },
  "no details": { caption: "an app with no actions to load shows that there are no details.", args: { appId: "canvas", bare: true } },
  "request access relay": {
    caption: "asking to get into an app that relays: using it as a relay is on unless the person turns it off.",
    args: { appId: "playlistz", relay: { key: "playlistz-relay", provides: true } },
  },
  "admin relay holding": {
    caption: "the app's side: its admins decide whether it holds items for members, and see what that takes.",
    args: {
      appId: "freqhole",
      relay: {
        key: "freqhole-relay",
        provides: true,
        holdsForMembers: true,
        retentionDays: 30,
        storage: { used: 120 * MIB, allowed: 1024 * MIB, datasets: [{ name: "messages", bytes: 80 * MIB }, { name: "friends", bytes: 40 * MIB }] },
      },
    },
  },
} satisfies Record<string, { caption: string; args: Partial<AppDetailDemoProps> }>;

export const States: Story = {
  ...statesStory(states, (args: AppDetailDemoProps) => <AppDetailDemo {...args} />),
  play: autoplay(async ({ args, canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);

    const member = inState(canvasElement, "member");
    await expect(member.getByText(t("apps-access-member"))).toBeVisible();
    await expect(member.queryByRole("region", { name: new RegExp(t("apps-members")) })).toBeNull();

    const request = inState(canvasElement, "request access");
    await userEvent.type(request.getByRole("textbox", { name: t("knock-request-message") }), "sluggo said to ask you");
    await userEvent.click(request.getByRole("button", { name: t("access-knock-label") }));
    await expect(await request.findByText(t("access-knock-pending"))).toBeVisible();

    await expect(inState(canvasElement, "no details").getByText(t("apps-no-details"))).toBeVisible();

    const requestRelay = inState(canvasElement, "request access relay");
    await expect(requestRelay.getByRole("switch", { name: t("apps-relay-use") })).toBeChecked();
    await userEvent.click(requestRelay.getByRole("button", { name: t("access-knock-label") }));
    await expect(args.onKnock).toHaveBeenCalledWith("playlistz", expect.objectContaining({ useRelay: true }));

    const holding = within(inState(canvasElement, "admin relay holding").getByRole("region", { name: t("apps-relay-holding") }));
    await expect(holding.getByText(t("storage-size-mib", { value: 80 }))).toBeVisible();
    await userEvent.click(holding.getByRole("switch", { name: t("apps-relay-hold") }));
    await expect(args.onRelayHolding).toHaveBeenCalledWith("freqhole", false);
  }),
};

const skeinRelay = { key: "skein-relay", provides: true, checkedAt: Date.parse("2026-12-27T12:00:00Z"), retentionDays: 30 };
const relayStates = {
  "provides and on": { caption: "the app offers a relay and the member uses it (the default).", args: { relay: skeinRelay } },
  "provides and off": { caption: "the app offers a relay and the member turned it off.", args: { relay: skeinRelay, relayUse: "off" } },
  "not providing right now": {
    caption: "the app stopped offering a relay: the toggle stays, keeps the member's choice, and is disabled with one line until it returns.",
    args: { relay: { ...skeinRelay, provides: false }, relayUse: "off" },
  },
  "never offered": { caption: "an app that never offered a relay shows no toggle.", args: {} },
} satisfies Record<string, { caption: string; args: Partial<AppDetailDemoProps> }>;

/** the per-app relay toggle (relay spec 2.2b). the `provides` control flips the provider state live; the choice never resets. */
export const RelayToggle: Story = {
  ...statesStory(relayStates, (args: AppDetailDemoProps) => <AppDetailDemo {...args} appId="skein" />),
  argTypes: { ...statesStory(relayStates, () => null).argTypes, provides: { control: "boolean" } },
  parameters: { ...statesStory(relayStates, () => null).parameters, controls: { include: ["state", "provides"] } },
  play: autoplay(async ({ args, canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const toggle = (state: string) => inState(canvasElement, state).queryByRole("switch", { name: t("apps-relay-use") });

    await expect(inState(canvasElement, "provides and on").getByText(t("apps-relay-retention", { days: 30 }))).toBeVisible();
    await expect(toggle("provides and on")).toBeChecked();
    await userEvent.click(toggle("provides and on")!);
    await expect(args.onRelayUse).toHaveBeenCalledWith("skein", "off");
    await expect(toggle("provides and on")).not.toBeChecked();

    await expect(toggle("provides and off")).not.toBeChecked();
    await userEvent.click(toggle("provides and off")!);
    await expect(args.onRelayUse).toHaveBeenLastCalledWith("skein", "use");

    await expect(toggle("not providing right now")).toBeDisabled();
    await expect(toggle("not providing right now")).not.toBeChecked();
    await expect(toggle("not providing right now")).toHaveAccessibleDescription(t("apps-relay-not-providing"));

    await expect(toggle("never offered")).toBeNull();
  }),
};
