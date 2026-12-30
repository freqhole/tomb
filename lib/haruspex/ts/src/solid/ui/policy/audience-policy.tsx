import { For, Show } from "solid-js";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import type { PresenceAudience } from "../../../social/profile/presence.js";
import { useT } from "../i18n/context.jsx";
import { PersonRow } from "../people/person-row.jsx";
import { SegmentedChoice } from "../settings/segmented-choice.jsx";
import { ToggleRow } from "../settings/toggle-row.jsx";

const fields = ["friend", "message", "profile", "online"] as const;
type AudienceField = (typeof fields)[number];

export interface BlockedPeopleProps {
  blocked: readonly PersonView[];
  onUnblock: (id: string) => void;
}

export function AudiencePolicy(props: BlockedPeopleProps & {
  audiences: Record<AudienceField, PresenceAudience>; // needs: peer.settings
  relay: boolean; // needs: peer.settings
  onAudienceChange: (field: AudienceField, audience: PresenceAudience) => void;
  onRelayChange: (enabled: boolean) => void;
}) {
  const t = useT();
  const audiences = () => (["friends", "everyone", "nobody"] as const).map(value => ({ value, label: t(`settings-audience-${value}`) }));
  return (
    <section class="hx-flow" aria-label={t("policy-region")}>
      <h2>{t("policy-heading")}</h2>
      <For each={fields}>{field => (
        <SegmentedChoice label={t(`policy-${field}`)} options={audiences()} value={props.audiences[field]} onChange={value => props.onAudienceChange(field, value)} />
      )}</For>
      <ToggleRow label={t("policy-relay")} description={t("policy-relay-detail")} checked={props.relay} onChange={props.onRelayChange} />
      <BlockedPeople {...props} />
    </section>
  );
}

export function BlockedPeople(props: BlockedPeopleProps) {
  const t = useT();
  return (
    <section class="hx-flow" aria-label={t("policy-blocked")}>
      <h3>{t("policy-blocked")}</h3>
      <Show when={props.blocked.length} fallback={<p>{t("policy-none-blocked")}</p>}>
        <ul class="hx-flow__list">
          <For each={props.blocked}>{person => (
            <li class="hx-flow__row">
              <PersonRow person={person} />
              <button type="button" class="hx-button hx-button--secondary" aria-label={t("policy-unblock-person", { name: person.name })} onClick={() => props.onUnblock(person.id)}>{t("policy-unblock")}</button>
            </li>
          )}</For>
        </ul>
      </Show>
    </section>
  );
}
