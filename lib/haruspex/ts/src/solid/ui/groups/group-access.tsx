import { createMemo, createSignal, For, Show, type JSX } from "solid-js";
import type { GroupDetailView, GroupView } from "../../../panel/view-models/groups.js";
import { useDateFormatter, useT } from "../i18n/context.jsx";
import { memorySource } from "../list/source.js";
import { VirtualList } from "../list/virtual-list.jsx";
import { activateRow } from "../patterns/row/activate-row.js";
import { Row } from "../patterns/row/index.jsx";
import { ListSearch } from "../list-tools/list-search.jsx";
import { BackButton, Badge, Icon, Inline } from "../primitives/index.js";
import { PersonRow } from "../people/person-row.jsx";
import { lifetimeLabel } from "../policy/lifetime-choice.jsx";
import { HxPresentationCard } from "../presentation/index.js";
import { ConfirmRemoval } from "../shared/confirm-removal.jsx";
import { EmptyState } from "../shared/empty-state.jsx";

export type GroupListItem = Omit<GroupView, "createdAt"> & {
  /** unix ms or an ISO date; without it the given order stays. */
  createdAt?: number | string;
};

/** searchable groups, newest first; a row opens the group's detail, where its actions live. */
export function GroupList(props: {
  groups: readonly GroupListItem[];
  onOpen: (id: string) => void;
  selectedId?: string;
  heading?: string;
}) {
  const t = useT();
  const date = useDateFormatter();
  const [query, setQuery] = createSignal("");
  const created = (group: GroupListItem) => typeof group.createdAt === "string" ? Date.parse(group.createdAt) || 0 : group.createdAt ?? 0;
  const rows = createMemo(() => {
    const needle = query().trim().toLocaleLowerCase();
    return props.groups
      .filter(group => !needle || [group.name, group.bio].some(text => text?.toLocaleLowerCase().includes(needle)))
      .sort((a, b) => created(b) - created(a));
  });
  const source = memorySource(rows);
  return (
    <section class="hx-flow" aria-label={props.heading ?? t("groups-list")}>
      <h2>{props.heading ?? t("groups-list")}</h2>
      <Show when={props.groups.length} fallback={<EmptyState title={t("groups-empty")} detail={t("groups-empty-detail")} />}>
        <ListSearch value={query()} onInput={setQuery} label={t("groups-search")} />
        <div onKeyDown={activateRow}>
          <VirtualList source={source} key={group => group.id} label={props.heading ?? t("groups-list")}
            estimateSize={56} empty={<EmptyState title={t("groups-no-match")} />}>
            {row => {
              const group = row();
              const when = group.createdAt === undefined ? "" : date(group.createdAt, "day");
              return (
                <Row title={group.name} label={t("groups-open-group", { name: group.name })}
                  leading={<HxPresentationCard card={group} avatarOnly />} subtitle={group.bio}
                  meta={when ? t("groups-created-on", { when }) : undefined}
                  trailing={<Inline><Badge>{t(`groups-role-${group.role}`)}</Badge><Icon name="chevron-right" /></Inline>}
                  selected={props.selectedId === group.id} tabIndex={-1} actions={{ primary: () => props.onOpen(group.id) }} />
              );
            }}
          </VirtualList>
        </div>
      </Show>
    </section>
  );
}

export function GroupDetail(props: {
  group: GroupDetailView;
  joinRequests?: JSX.Element;
  onAction: (action: "back" | "preview-invite" | "invite" | "cancel-invite" | "leave" | "confirm-leave" | "cancel-leave") => void;
  onMemberAction?: (id: string, action: { role: GroupView["role"] } | "remove") => void;
}) {
  const t = useT();
  const [removing, setRemoving] = createSignal<{ groupId: string; memberId: string }>();
  return (
    <section class="hx-flow" aria-label={t("groups-detail")}>
      <div class="hx-flow__actions">
        <BackButton label={t("groups-back")} onClick={() => props.onAction("back")} />
      </div>
      <HxPresentationCard card={props.group} heading kindLabel={t("presentation-card-group")} />
      <h3>{t("groups-members")}</h3>
      <ul class="hx-group-panel__list">
        <For each={props.group.members}>{member => (
          <li class="hx-group-panel__row">
            <PersonRow person={member.person} />
            <div class="hx-group-panel__status">
              <div>{t(`groups-role-${member.role}`)}</div>
              <div>{lifetimeLabel(t, member.lifetime)}</div>
            </div>
            <Show when={props.group.role === "admin" && member.canManage && props.onMemberAction}>{act => (
              <Show when={removing()?.groupId === props.group.id && removing()?.memberId === member.person.id} fallback={
                <div class="hx-flow__actions">
                  <button type="button" class="hx-button hx-button--secondary" onClick={() => act()(member.person.id, { role: member.role === "admin" ? "member" : "admin" })}>
                    {t(member.role === "admin" ? "groups-make-member" : "groups-make-admin", { name: member.person.name })}
                  </button>
                  <button type="button" class="hx-button hx-button--danger" aria-label={t("groups-remove-member", { name: member.person.name })}
                    onClick={() => setRemoving({ groupId: props.group.id, memberId: member.person.id })}>{t("devices-remove")}</button>
                </div>
              }>
                <ConfirmRemoval name={member.person.name} detail={t("groups-remove-member-detail")} onCancel={() => setRemoving(undefined)}
                  onConfirm={() => { setRemoving(undefined); act()(member.person.id, "remove"); }} />
              </Show>
            )}</Show>
          </li>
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
