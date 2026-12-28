import { AccessApproval, AccessRequest, GrantedAccess, PanelPopover, useT, type AccessApprovalView, type GrantLifetime } from "@freqhole/haruspex/solid/ui";
import { createSignal, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { people } from "../../_data/cast";
import { Pane, Stage } from "../../_stage/stage";
import { statesStory } from "../../_support/states";

type Args = Parameters<typeof AccessRequest>[0] &
  Omit<Parameters<typeof AccessApproval>[0], "request"> & Pick<Parameters<typeof PanelPopover>[0], "onSelect">;

function KnockAndApproval(args: Args) {
  const t = useT();
  const [status, setStatus] = createSignal<Parameters<typeof AccessRequest>[0]["status"]>();
  const [message, setMessage] = createSignal("i'd like to listen to the club's records.");
  const [name, setName] = createSignal(args.name);
  const [role, setRole] = createSignal<AccessApprovalView["role"]>("viewer");
  const [lifetime, setLifetime] = createSignal<GrantLifetime>({ kind: "never" });
  const current = () => status() ?? args.status;
  const decision = () => {
    const value = current();
    return value === "approved" || value === "denied" || value === "expired" ? value : "pending";
  };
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
            <AccessApproval
              request={{ person: { ...people.oona, name: name() }, resource: args.resource, message: message(), role: role(), roles: ["viewer", "member", "admin"], decision: decision(), lifetime: lifetime() }}
              onRoleChange={value => { args.onRoleChange(value); setRole(value); }}
              onLifetimeChange={value => { args.onLifetimeChange(value); setLifetime(value); }}
              onDecision={(...result) => { args.onDecision(...result); setStatus(result[0]); }}
            />
            <Show when={decision() === "approved"}>
              <GrantedAccess grants={[{ resource: args.resource, role: role(), lifetime: lifetime() }]} />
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
    onSubmit: fn(), onRoleChange: fn(), onLifetimeChange: fn(), onDecision: fn(), onSelect: fn(),
  },
  render: KnockAndApproval,
} satisfies Meta<Args>;

export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = {};

const states = {
  ask: { caption: "oona writes a knock; the admin has nothing to review yet.", args: {} },
  "awaiting approval": { caption: "the knock is pending and the admin picks a role and lifetime.", args: { status: "pending" } },
  approved: { caption: "approved; the admin sees the granted access.", args: { status: "approved" } },
  denied: { caption: "the admin denied the knock.", args: { status: "denied" } },
  expired: { caption: "the knock expired before a decision.", args: { status: "expired" } },
  failed: { caption: "the knock could not be sent.", args: { status: "failed" } },
} satisfies Record<string, { caption: string; args: Partial<Args> }>;

export const States: Story = statesStory(states, KnockAndApproval);
