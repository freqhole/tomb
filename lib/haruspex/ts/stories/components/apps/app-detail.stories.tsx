import { AppDetail, type AppView } from "@freqhole/haruspex/solid/ui";
import { createSignal, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { castNames, people } from "../../_data/cast";
import { createSampleAppDirectory } from "../../_data/apps/sample-apps";
import { storyTranslator } from "../../_support/pseudo";
import { Pane, Stage } from "../../_stage/stage";

function AppDetailDemo(props: { appId: string; onBack: () => void; bare?: boolean }) {
  const directory = createSampleAppDirectory(name => people[name], castNames);
  const [open, setOpen] = createSignal(true);
  const app = (): AppView | undefined => directory.apps.find(entry => entry.id === props.appId);
  const actions = props.bare ? undefined : directory;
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

const meta = {
  title: "Components/Apps/App detail",
  component: AppDetailDemo,
  tags: ["autodocs"],
  parameters: {
    haruspex: { flow: "F8", previewOnly: true, needs: ["peer.appDirectory"] },
    docs: { description: { component: "one app: what it is, whether you can get in, a request to get in when you cannot, and for its admins the pending requests, details and members." } },
  },
  args: { appId: "freqhole", onBack: fn() },
  render: args => <AppDetailDemo {...args} />,
} satisfies Meta<typeof AppDetailDemo>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Admin: Story = {
  play: async ({ canvasElement, globals }) => {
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
  },
};

export const Member: Story = {
  args: { appId: "skein" },
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    await expect(canvas.getByText(t("apps-access-member"))).toBeVisible();
    await expect(canvas.queryByRole("region", { name: new RegExp(t("apps-members")) })).toBeNull();
  },
};

export const RequestAccess: Story = {
  args: { appId: "playlistz" },
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    await userEvent.type(canvas.getByRole("textbox", { name: t("knock-request-message") }), "sluggo said to ask you");
    await userEvent.click(canvas.getByRole("button", { name: t("access-knock-label") }));
    await expect(await canvas.findByText(t("access-knock-pending"))).toBeVisible();
  },
};

export const NoDetails: Story = {
  args: { appId: "canvas", bare: true },
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    await expect(within(canvasElement).getByText(t("apps-no-details"))).toBeVisible();
  },
};
