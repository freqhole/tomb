import { For, Show, type JSX } from "solid-js";
import type { GroupDetailView, GroupView } from "../../../panel/view-models/groups.js";
import { PersonRow } from "../people/person-row.jsx";
import { EmptyState } from "../shared/empty-state.jsx";

export function GroupList(props: { groups: readonly GroupView[]; onOpen: (id: string) => void }) {
  return (
    <section class="hx-flow" aria-label="groups">
      <h2>groups</h2>
      <Show when={props.groups.length} fallback={<EmptyState title="no groups yet" detail="groups you join will appear here." />}>
        <ul class="hx-group-panel__list">
          <For each={props.groups}>{group => (
            <li class="hx-group-panel__row">
              <div class="hx-group-panel__name"><strong>{group.name}</strong><p class="hx-group-panel__status">{group.role}</p></div>
              <button type="button" class="hx-button hx-button--secondary" aria-label={`open ${group.name}`} onClick={() => props.onOpen(group.id)}>open</button>
            </li>
          )}</For>
        </ul>
      </Show>
    </section>
  );
}

export function GroupDetail(props: {
  group: GroupDetailView;
  joinRequests?: JSX.Element;
  onAction: (action: "back" | "preview-invite" | "invite" | "cancel-invite" | "leave" | "confirm-leave" | "cancel-leave") => void;
}) {
  return (
    <section class="hx-flow" aria-label="group detail">
      <div class="hx-flow__actions">
        <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onAction("back")}>back to groups</button>
      </div>
      <h2>{props.group.name}</h2>
      <p>{props.group.description}</p>
      <h3>members</h3>
      <ul class="hx-group-panel__list">
        <For each={props.group.members}>{member => (
          <li class="hx-group-panel__row"><PersonRow person={member.person} /><span class="hx-group-panel__status">{member.role}</span></li>
        )}</For>
      </ul>
      <Show when={props.group.invite} fallback={
        <Show when={props.group.role === "admin"}>
          <div class="hx-flow__actions"><button type="button" class="hx-button hx-button--secondary" onClick={() => props.onAction("preview-invite")}>invite someone</button></div>
        </Show>
      }>{invite => (
        <section class="hx-flow-notice" aria-label="invite preview">
          <strong>invite {invite().person.name} as {invite().role}</strong>
          <p>this invitation grants:</p>
          <ul><For each={invite().grants}>{grant => <li>{grant}</li>}</For></ul>
          <div class="hx-flow__actions">
            <button type="button" class="hx-button hx-button--primary" onClick={() => props.onAction("invite")}>send invite</button>
            <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onAction("cancel-invite")}>cancel invite</button>
          </div>
        </section>
      )}</Show>
      {props.joinRequests}
      <Show when={props.group.leavePending} fallback={
        <div class="hx-flow__actions"><button type="button" class="hx-button hx-button--danger" onClick={() => props.onAction("leave")}>leave group</button></div>
      }>
        <p>leave {props.group.name}? you may lose access to things shared with the group.</p>
        <div class="hx-flow__actions">
          <button type="button" class="hx-button hx-button--danger" onClick={() => props.onAction("confirm-leave")}>confirm leave</button>
          <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onAction("cancel-leave")}>stay in group</button>
        </div>
      </Show>
    </section>
  );
}
