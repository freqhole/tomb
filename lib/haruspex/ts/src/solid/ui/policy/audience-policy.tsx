import { For, Show } from "solid-js";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import type { PresenceAudience } from "../../../social/profile/presence.js";
import { PersonRow } from "../people/person-row.jsx";
import { SegmentedChoice } from "../settings/segmented-choice.jsx";
import { ToggleRow } from "../settings/toggle-row.jsx";

const labels = {
  friend: "who may send me a friend request",
  message: "who may message me",
  profile: "who may see my profile",
  online: "who may see me online",
} as const;
const fields = ["friend", "message", "profile", "online"] as const;
const audiences = (["friends", "everyone", "nobody"] as const).map(value => ({ value, label: value }));

export function AudiencePolicy(props: {
  audiences: Record<keyof typeof labels, PresenceAudience>; // needs: peer.settings
  relay: boolean; // needs: peer.settings
  blocked: readonly PersonView[];
  onAudienceChange: (field: keyof typeof labels, audience: PresenceAudience) => void;
  onRelayChange: (enabled: boolean) => void;
  onUnblock: (id: string) => void;
}) {
  return (
    <section class="hx-flow" aria-label="audience policy">
      <h2>who can reach me</h2>
      <For each={fields}>{field => (
        <SegmentedChoice label={labels[field]} options={audiences} value={props.audiences[field]} onChange={value => props.onAudienceChange(field, value)} />
      )}</For>
      <ToggleRow label="allow relays" description="let an instance pass along requests when a peer is offline." checked={props.relay} onChange={props.onRelayChange} />
      <h3>blocked people</h3>
      <Show when={props.blocked.length} fallback={<p>no one is blocked.</p>}>
        <ul class="hx-flow__list">
          <For each={props.blocked}>{person => (
            <li class="hx-flow__row">
              <PersonRow person={person} />
              <button type="button" class="hx-button hx-button--secondary" aria-label={`unblock ${person.name}`} onClick={() => props.onUnblock(person.id)}>unblock</button>
            </li>
          )}</For>
        </ul>
      </Show>
    </section>
  );
}
