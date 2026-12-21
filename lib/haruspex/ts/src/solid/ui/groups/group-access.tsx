import { For, Show, type JSX } from "solid-js";
import type { GroupDetailView, GroupView } from "../../../panel/view-models/groups.js";
import { useT } from "../i18n/context.jsx";
import { PersonRow } from "../people/person-row.jsx";
import { EmptyState } from "../shared/empty-state.jsx";

export function GroupList(props: { groups: readonly GroupView[]; onOpen: (id: string) => void }) {
  const t = useT();
  return (
    <section class="hx-flow" aria-label={t("groups-list")}>
      <h2>{t("groups-list")}</h2>
      <Show when={props.groups.length} fallback={<EmptyState title={t("groups-empty")} detail={t("groups-empty-detail")} />}>
        <ul class="hx-group-panel__list">
          <For each={props.groups}>{group => (
            <li class="hx-group-panel__row">
              <div class="hx-group-panel__name"><strong>{group.name}</strong><p class="hx-group-panel__status">{t(`groups-role-${group.role}`)}</p></div>
              <button type="button" class="hx-button hx-button--secondary" aria-label={t("groups-open-group", { name: group.name })} onClick={() => props.onOpen(group.id)}>{t("groups-open")}</button>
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
  const t = useT();
  return (
    <section class="hx-flow" aria-label={t("groups-detail")}>
      <div class="hx-flow__actions">
        <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onAction("back")}>{t("groups-back")}</button>
      </div>
      <h2>{props.group.name}</h2>
      <p>{props.group.description}</p>
      <h3>{t("groups-members")}</h3>
      <ul class="hx-group-panel__list">
        <For each={props.group.members}>{member => (
          <li class="hx-group-panel__row"><PersonRow person={member.person} /><span class="hx-group-panel__status">{t(`groups-role-${member.role}`)}</span></li>
        )}</For>
      </ul>
      <Show when={props.group.invite} fallback={
        <Show when={props.group.role === "admin"}>
          <div class="hx-flow__actions"><button type="button" class="hx-button hx-button--secondary" onClick={() => props.onAction("preview-invite")}>{t("groups-invite-someone")}</button></div>
        </Show>
      }>{invite => (
        <section class="hx-flow-notice" aria-label={t("groups-invite-preview")}>
          <strong>{t("groups-invite-as", { name: invite().person.name, role: t(`groups-role-${invite().role}`) })}</strong>
          <p>{t("groups-invite-grants")}</p>
          <ul><For each={invite().grants}>{grant => <li>{grant}</li>}</For></ul>
          <div class="hx-flow__actions">
            <button type="button" class="hx-button hx-button--primary" onClick={() => props.onAction("invite")}>{t("groups-send-invite")}</button>
            <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onAction("cancel-invite")}>{t("groups-cancel-invite")}</button>
          </div>
        </section>
      )}</Show>
      {props.joinRequests}
      <Show when={props.group.leavePending} fallback={
        <div class="hx-flow__actions"><button type="button" class="hx-button hx-button--danger" onClick={() => props.onAction("leave")}>{t("groups-leave")}</button></div>
      }>
        <p>{t("groups-leave-question", { name: props.group.name })}</p>
        <div class="hx-flow__actions">
          <button type="button" class="hx-button hx-button--danger" onClick={() => props.onAction("confirm-leave")}>{t("groups-confirm-leave")}</button>
          <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onAction("cancel-leave")}>{t("groups-stay")}</button>
        </div>
      </Show>
    </section>
  );
}
