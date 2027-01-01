import { AccessRequest, AppKnockCard, GrantedAccess, PanelPopover, useT, type GrantLifetime } from "@freqhole/haruspex/solid/ui";
import { createSignal, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { people } from "../../_data/cast";
import { Pane, Stage } from "../../_stage/stage";
import { statesStory } from "../../_support/states";

type Args = Parameters<typeof AccessRequest>[0] &
  { onDecision: NonNullable<Parameters<typeof AppKnockCard>[0]["onDecision"]> } & Pick<Parameters<typeof PanelPopover>[0], "onSelect"> &
  { trust?: Parameters<typeof AppKnockCard>[0]["knock"]["trust"] };

type Grant = Parameters<typeof GrantedAccess>[0]["grants"][number];

function KnockAndApproval(args: Args) {
  const t = useT();
  const [status, setStatus] = createSignal<Parameters<typeof AccessRequest>[0]["status"]>();
  const [message, setMessage] = createSignal("i'd like to listen to the club's records.");
  const [name, setName] = createSignal(args.name);
  const [grant, setGrant] = createSignal<{ role: Grant["role"]; lifetime: GrantLifetime }>();
  const current = () => status() ?? args.status;
  return (
    <Stage ariaLabel={t("access-request-and-approval")}>
      <Pane cast="oona">
        <AccessRequest resource={args.resource} name={args.name} status={current()} onSubmit={(requester, text) => {
          args.onSubmit(requester, text);
          setName(requester);
          setMessage(text);
          setStatus("pending");
        }} />
      </Pane>
      <Pane cast="irma" name={t("access-admin-pane", { name: people.irma.name })}>
        <PanelPopover ariaLabel={t("access-admin-inbox")} tabs={[{ id: "requests", label: t("inbox-tab-requests") }]} selected="requests" onSelect={args.onSelect}>
          <Show when={current() !== "draft" && current() !== "failed"} fallback={<p>{t("access-no-request")}</p>}>
            <AppKnockCard app={args.resource} roles={["viewer", "member", "admin"]} lifetime
              knock={{ id: "oona", person: { ...people.oona, name: name() }, message: message(), trust: args.trust }}
              onDecision={current() === "pending" ? (decision, role, lifetime) => {
                args.onDecision(decision, role, lifetime);
                if (decision === "approve" && role && lifetime) setGrant({ role: role as Grant["role"], lifetime });
                setStatus(decision === "approve" ? "approved" : decision === "decline" ? "denied" : "pending");
              } : undefined} />
            <Show when={current() === "approved"}>
              <GrantedAccess grants={[{ resource: args.resource, ...grant() ?? { role: "viewer", lifetime: { kind: "never" } } }]} />
            </Show>
          </Show>
        </PanelPopover>
      </Pane>
    </Stage>
  );
}

const meta = {
  title: "Components/Access/Knock and approval",
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F9", needs: ["peer.accessRequests", "peer.grantLifetime"] } },
  args: {
    resource: "record club player", name: people.oona.name, status: "draft",
    onSubmit: fn(), onDecision: fn(), onSelect: fn(),
  },
  render: KnockAndApproval,
} satisfies Meta<Args>;

export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = {};

const states = {
  ask: { caption: "oona writes a knock; the admin has nothing to review yet.", args: {} },
  "awaiting approval": { caption: "the knock is pending; the admin sees the same card as the app's requests, with role and lifetime.", args: { status: "pending" } },
  "mutual friends": { caption: "the app's owner sees which of their friends also know the person asking.", args: { status: "pending", trust: { mutualFriends: [people.fritzi.name, people.rollo.name] } } },
  "second admin": { caption: "another admin sees only that the person also uses another app, never whose friend they are.", args: { status: "pending", trust: { limited: { otherApp: true } } } },
  approved: { caption: "approved; the admin sees the granted access.", args: { status: "approved" } },
  denied: { caption: "the admin denied the knock.", args: { status: "denied" } },
  expired: { caption: "the knock expired before a decision.", args: { status: "expired" } },
  failed: { caption: "the knock could not be sent.", args: { status: "failed" } },
} satisfies Record<string, { caption: string; args: Partial<Args> }>;

export const States: Story = statesStory(states, KnockAndApproval);
