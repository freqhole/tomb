import { createSignal, For, Show } from "solid-js";
import type { PeerGroups, PeerGroupsSnapshot } from "../../../peer/groups.js";
import { useT } from "../i18n/context.jsx";
import { PersonProfileRef } from "../people/person-profile-ref.jsx";
import { HxPresentationCard } from "../presentation/index.js";
import { Button } from "../primitives/index.js";

export function GroupInvitations(props: {
  invitations: PeerGroupsSnapshot["invites"];
  groups: PeerGroups;
}) {
  const t = useT();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal(false);
  const respond = async (...args: Parameters<PeerGroups["respondToInvite"]>) => {
    if (busy()) return;
    setBusy(true);
    setError(false);
    try {
      const result = await props.groups.respondToInvite(...args);
      setError(!result.ok);
    } catch (cause) {
      console.error("group invitation response failed", cause);
      setError(true);
    } finally {
      setBusy(false);
    }
  };
  return <>
    <Show when={error()}><p role="alert">{t("groups-error-failed")}</p></Show>
    <For each={props.invitations}>{invitation => (
      <section class="hx-flow-notice" aria-label={t("groups-invitation-from", { name: invitation.group.owner.name })}>
        <HxPresentationCard card={invitation.group} />
        <p><PersonProfileRef person={invitation.group.owner}
          label={t("groups-owner", { name: invitation.group.owner.name })} /></p>
        <div class="hx-actions">
          <Button variant="secondary" disabled={busy()} onClick={() => { void respond(invitation.id, "decline"); }}>
            {t("groups-invitation-decline")}
          </Button>
          <Button variant="primary" data-tour="group-invitation-accept"
            disabled={busy()} onClick={() => { void respond(invitation.id, "accept"); }}>
            {t("groups-invitation-accept")}
          </Button>
        </div>
      </section>
    )}</For>
  </>;
}
