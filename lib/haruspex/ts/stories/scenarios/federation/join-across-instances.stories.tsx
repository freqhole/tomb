import { AccessApproval, AccessRequest, GroupDirectory, MembershipCredential, useT, type AccessApprovalView, type GrantLifetime, type MembershipCredentialView } from "@freqhole/haruspex/solid/ui";
import { createSignal, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { people } from "../../_data/cast";
import { Pane, Stage } from "../../_stage/stage";
import { club, credential, directory, rule } from "../../components/federation/fixtures";

const meta = {
  title: "Scenarios/Federation/Join across instances",
  parameters: {
    docs: { description: { story: "nancy knocks on rollo's instance, rollo chooses a grant lifetime and approves, and butch accepts the credential using an existing trust rule. explore what changes on expiry and revocation." } },
    haruspex: { flow: "F20", previewOnly: true, needs: ["peer.groupDirectory", "peer.accessRequests", "peer.grantLifetime", "peer.groupMembershipCredentials", "peer.instanceTrust"], milestone: "FED1" },
  },
  args: { start: "join", onSubmit: fn(), onRoleChange: fn(), onLifetimeChange: fn(), onDecision: fn(), onRenew: fn(), onRevoke: fn(), onExpire: fn(), onLeave: fn() },
  render: args => {
    const t = useT();
    const [knock, setKnock] = createSignal<Parameters<typeof AccessRequest>[0]["status"]>(args.start === "join" ? "draft" : "approved");
    const [requester, setRequester] = createSignal(people.nancy);
    const [message, setMessage] = createSignal("");
    const [role, setRole] = createSignal<AccessApprovalView["role"]>("member");
    const [lifetime, setLifetime] = createSignal<GrantLifetime>({ kind: "inactive", days: 90 });
    const [status, setStatus] = createSignal<MembershipCredentialView["status"]>(args.start === "join" ? "valid" : args.start);
    const [confirming, setConfirming] = createSignal(false);
    const [renewal, setRenewal] = createSignal(false);
    const access = () => knock() !== "approved" ? t("instances-scenario-waiting") :
      status() === "revoked" ? t("instances-scenario-revoked") :
      status() === "expired" ? t("instances-scenario-expired") :
      t("instances-scenario-accepted", { name: requester().name, role: t(`groups-role-${rule.role}`), resource: rule.resource });
    return (
      <Stage ariaLabel={t("instances-scenario")}>
        <Pane cast="nancy">
          <Show when={knock() === "approved"} fallback={
            <GroupDirectory model={{ ...directory, membership: false, entries: undefined }} onLeave={args.onLeave}
              joinRequest={<AccessRequest resource={club.name} name={people.nancy.name} scope="group" status={knock()}
                onSubmit={(name, text) => {
                  args.onSubmit(name, text);
                  setRequester({ ...people.nancy, name: name.trim() || people.nancy.name }); setMessage(text); setKnock("pending");
                }} />} />
          }>
            <MembershipCredential model={{ ...credential, group: { ...credential.group, role: role() === "admin" ? "admin" : "member" }, status: status() }}
              onRenew={() => { args.onRenew(); setRenewal(true); }} />
            <Show when={renewal() && status() !== "revoked"}><p role="status">{t("instances-scenario-renewal")}</p></Show>
          </Show>
        </Pane>
        <Pane name={t("instances-scenario-pane", people.rollo)}>
          <Show when={knock() === "draft"} fallback={
            <AccessApproval request={{ scope: "group", person: requester(), resource: club.name, message: message(), roles: ["member", "admin"], role: role(),
              decision: knock() === "approved" ? "approved" : knock() === "denied" ? "denied" : "pending", lifetime: lifetime() }}
              onRoleChange={value => { args.onRoleChange(value); setRole(value); }}
              onLifetimeChange={value => { args.onLifetimeChange(value); setLifetime(value); }}
              onDecision={(...result) => { args.onDecision(...result); setKnock(result[0]); }} />
          }>
            <p>{t("instances-scenario-inbox-empty")}</p>
          </Show>
          <Show when={knock() === "approved" && (status() === "valid" || status() === "expiring")}>
            <div class="hx-flow__actions">
              <Show when={confirming()} fallback={
                <button type="button" class="hx-button hx-button--danger" onClick={() => setConfirming(true)}>{t("instances-scenario-revoke")}</button>
              }>
                <button type="button" class="hx-button hx-button--danger" onClick={() => { args.onRevoke(); setStatus("revoked"); }}>{t("instances-scenario-confirm-revoke")}</button>
                <button type="button" class="hx-button hx-button--secondary" onClick={() => setConfirming(false)}>{t("friends-detail-cancel")}</button>
              </Show>
              <button type="button" class="hx-button hx-button--secondary" onClick={() => { args.onExpire(); setStatus("expired"); }}>{t("instances-scenario-expire")}</button>
            </div>
          </Show>
        </Pane>
        <Pane name={t("instances-scenario-pane", people.butch)}>
          <section class="hx-flow" aria-label={t("instances-trust-title")}>
            <h2>{t("instances-trust-title")}</h2>
            <p>{t("instances-group-and-issuer", { group: rule.group.name, issuer: rule.issuer.name })}</p>
            <p role="status">{access()}</p>
          </section>
        </Pane>
      </Stage>
    );
  },
} satisfies Meta<Pick<Parameters<typeof AccessRequest>[0], "onSubmit"> & Omit<Parameters<typeof AccessApproval>[0], "request"> &
  Pick<Parameters<typeof MembershipCredential>[0], "onRenew"> & Pick<Parameters<typeof GroupDirectory>[0], "onLeave"> &
  { start: "join" | "expiring" | "expired" | "revoked"; onRevoke: () => void; onExpire: () => void }>;

export default meta;
type Story = StoryObj<typeof meta>;
export const KnockApproveAndUse: Story = {};
export const ExpiringSoon: Story = { args: { start: "expiring" } };
export const Expired: Story = { args: { start: "expired" } };
export const Revoked: Story = { args: { start: "revoked" } };
