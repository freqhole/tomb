import { createMemo, createSignal, createUniqueId, For, Show, useContext, type JSX } from "solid-js";
import { accentFromHex, accentToHex } from "../../../state/accent-color.js";
import type { FriendListViewModel, FriendView } from "../../../panel/view-models/friend-list.js";
import type { GroupResult, PeerGroups, PeerGroupsSnapshot } from "../../../peer/groups.js";
import type { PeerSnapshot } from "../../../peer/api.js";
import { parsePeerKey } from "../../../identity/index.js";
import { CreateGroupSheet, GroupAvatarPicker } from "./create-group-sheet.jsx";
import type { PanelGroup } from "./group-row.jsx";
import { useDateFormatter, useT } from "../i18n/context.jsx";
import { PersonProfileRef, PersonProfiles } from "../people/person-profile-ref.jsx";
import { HxPresentationCard } from "../presentation/index.js";
import { ConfirmRemoval } from "../shared/confirm-removal.jsx";
import { LimitNotice } from "../shared/limit-notice.jsx";
import { BackButton, Button } from "../primitives/index.js";
import type { MenuAction } from "../patterns/menu/index.jsx";
import { Row } from "../patterns/row/index.jsx";
import { SearchField } from "../patterns/search-field/index.jsx";
import { WorkspaceDetail, WorkspaceLayout } from "../social-panel/workspace-layout.jsx";

type OwnedGroup = PeerGroupsSnapshot["owned"][number];
type MemberGroup = PeerGroupsSnapshot["memberOf"][number];
type Group = OwnedGroup | MemberGroup;

export interface GroupPanelProps {
  snapshot: PeerGroupsSnapshot;
  limits?: PeerSnapshot["limits"];
  friends: FriendListViewModel;
  groups: PeerGroups;
  selectedId: () => string | undefined;
  onSelectedIdChange: (id: string | undefined) => void;
  showChatUnavailable?: boolean;
  canOpenChat?: (id: string) => boolean;
  onOpenChat?: (group: Group) => void;
  children: (model: {
    list: readonly PanelGroup[];
    busy: boolean;
    selectedId: string | undefined;
    open: (id: string) => void;
    create: () => void;
    menu: (row: PanelGroup) => readonly MenuAction[];
    inviteGroups: (personId: string) => readonly OwnedGroup[];
    invite: (group: OwnedGroup, friend: FriendView, onSuccess: () => void) => void;
  }) => JSX.Element;
}

export function GroupPanel(props: GroupPanelProps) {
  const t = useT();
  const date = useDateFormatter();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const [retryTarget, setRetryTarget] = createSignal<{ groupId: string; friendId: string }>();
  const [invitePicker, setInvitePicker] = createSignal(false);
  const [renameOpen, setRenameOpen] = createSignal(false);
  const [renameValue, setRenameValue] = createSignal("");
  const [removeTarget, setRemoveTarget] = createSignal<string>();
  const [deleteConfirm, setDeleteConfirm] = createSignal(false);
  const [leaveConfirm, setLeaveConfirm] = createSignal(false);
  const [lastOpened, setLastOpened] = createSignal<string>();
  const [creating, setCreating] = createSignal(false);
  const [memberQuery, setMemberQuery] = createSignal("");
  const profiles = useContext(PersonProfiles);
  const layout = useContext(WorkspaceLayout);
  const detailId = createUniqueId();
  let root: HTMLDivElement | undefined;
  const visibleMembers = (group: OwnedGroup) => {
    const query = memberQuery().trim().toLocaleLowerCase();
    if (!query) return group.members;
    return group.members.filter(member => [member.person.name, profiles?.friend(member.person.id)?.alias]
      .some(name => name?.toLocaleLowerCase().includes(query)));
  };
  // members without a profile to open still offer their actions from a plain click.
  const openMemberMenu = (id: string) => {
    const trigger = (layout?.wide() ? layout.pane() : root)?.querySelector<HTMLElement>(`[data-member="${CSS.escape(id)}"] [data-row-trigger]`);
    const box = trigger?.getBoundingClientRect();
    if (trigger && box) trigger.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true, clientX: box.left + box.width / 2, clientY: box.top + box.height / 2,
    }));
  };

  const list = createMemo(() => [
    ...props.snapshot.owned.map(group => ({ group, owned: true })),
    ...props.snapshot.memberOf.map(group => ({ group, owned: false })),
  ]);
  const selected = () => list().find(({ group }) => group.id === props.selectedId())?.group;
  const canOpenChat = (id: string) => !!props.onOpenChat && !!props.canOpenChat?.(id);
  const owned = (group: Group): group is OwnedGroup => props.snapshot.owned.some(item => item.id === group.id);
  const memberCount = (group: OwnedGroup) => group.members.length + group.pendingInvites.length;
  const friends = () => {
    const unique = new Map<string, FriendView>();
    for (const { friends: members } of props.friends.groups) {
      for (const friend of members) unique.set(friend.person.id, friend);
    }
    return [...unique.values()];
  };
  const errorText = () => {
    switch (error()) {
      case "unreachable": return t("groups-invite-unreachable");
      case "already_invited": return t("groups-error-already-invited");
      case "already_member": return t("groups-error-already-member");
      case "failed": return t("groups-error-failed");
      case "invalid_answer": return t("groups-error-invalid-answer");
      case "invalid_card": return t("groups-error-invalid-card");
      case "limit_reached": return t("groups-error-limit-reached");
      case "not_a_friend": return t("groups-error-not-a-friend");
      case "not_active": return t("groups-error-not-active");
      case "not_found": return t("groups-error-not-found");
      case "unsupported": return t("groups-error-unsupported");
      default: return undefined;
    }
  };
  const run = async <T,>(action: () => Promise<GroupResult<T>>, onSuccess?: () => void) => {
    if (busy()) return false;
    setBusy(true);
    setError(undefined);
    setRetryTarget(undefined);
    try {
      const result = await action();
      if (result.ok) {
        onSuccess?.();
        return true;
      }
      setError(result.reason);
      return false;
    } catch (cause) {
      console.error("group panel action failed", cause);
      setError("failed");
      return false;
    } finally {
      setBusy(false);
    }
  };
  const canInvite = (group: OwnedGroup, id: string) =>
    !group.members.some(member => member.person.id === id) &&
    !group.pendingInvites.some(invitation => invitation.person.id === id);
  const invite = async (group: OwnedGroup, friend: FriendView, onSuccess: () => void = () => { setInvitePicker(false); }) => {
    const key = parsePeerKey(friend.person.id);
    if (!key.ok) {
      console.error("cannot invite a friend with an invalid peer id");
      setError("failed");
      return;
    }
    const sent = await run(() => props.groups.invite(group.id, key.peer_key), onSuccess);
    if (!sent && error() === "unreachable") setRetryTarget({ groupId: group.id, friendId: friend.person.id });
  };
  const targetFriend = () => friends().find(friend => friend.person.id === retryTarget()?.friendId);
  const targetGroup = () => props.snapshot.owned.find(group => group.id === retryTarget()?.groupId);
  const closeDetail = () => {
    props.onSelectedIdChange(undefined);
    setInvitePicker(false);
    setRenameOpen(false);
    setDeleteConfirm(false);
    setLeaveConfirm(false);
    setRemoveTarget(undefined);
    setMemberQuery("");
  };
  const back = () => {
    closeDetail();
    queueMicrotask(() => root?.querySelector<HTMLElement>('.hx-people-row--group [aria-current="true"]')
      ?.closest<HTMLElement>('[role="listitem"]')?.focus());
  };
  const closeCreate = () => {
    setCreating(false);
    setError(undefined);
    queueMicrotask(() => root?.querySelector<HTMLElement>("[data-search-action] button")?.focus());
  };
  const open = (id: string, action: "open" | "invite" | "rename" | "delete" | "leave" = "open") => {
    const group = list().find(row => row.group.id === id)?.group;
    if (!group) return;
    layout?.activate?.();
    setError(undefined);
    setLastOpened(id);
    setInvitePicker(action === "invite");
    setRenameOpen(action === "rename");
    setRenameValue(action === "rename" ? group.name : "");
    setDeleteConfirm(action === "delete");
    setLeaveConfirm(action === "leave");
    props.onSelectedIdChange(id);
    if (action !== "open") queueMicrotask(() => {
      (layout?.wide() ? layout.pane() : root)?.querySelector<HTMLElement>(`[data-group-action="${action}"]`)?.focus();
    });
  };
  const menu = ({ group, owned }: PanelGroup): readonly MenuAction[] => [
    { id: "open", label: t("groups-open"), onSelect: () => open(group.id) },
    ...(owned ? [
      { id: "invite", label: t("groups-invite-someone"), onSelect: () => open(group.id, "invite") },
      { id: "rename", label: t("groups-rename"), onSelect: () => open(group.id, "rename") },
      { id: "delete", label: t("groups-delete"), danger: true, onSelect: () => open(group.id, "delete") },
    ] : [{ id: "leave", label: t("groups-leave"), danger: true, onSelect: () => open(group.id, "leave") }]),
  ];
  return (
    <div class="hx-flow" ref={el => { root = el; }}>
      <Show when={errorText()}>{message => <p role="alert">{message()}</p>}</Show>
      <LimitNotice limit="pendingInvites" limits={props.limits} />
      <LimitNotice limit="groups" limits={selected() ? undefined : props.limits} />
      <div hidden={Boolean(!layout?.wide() && (selected() || creating()))}>
          {props.children({
            get list() { return list(); },
            get busy() { return busy(); },
            get selectedId() { return lastOpened(); },
            open,
            create: () => { closeDetail(); setError(undefined); setCreating(true); },
            menu,
            inviteGroups: id => props.snapshot.owned.filter(group => canInvite(group, id)),
            invite: (group, friend, onSuccess) => { void invite(group, friend, onSuccess); },
          })}
      </div>
      <Show when={creating()}><WorkspaceDetail>
          <CreateGroupSheet saving={busy()} pictures={!!props.groups.setAvatar} onCancel={closeCreate}
            onCreate={draft => {
              const accent = accentFromHex(draft.accent ?? "");
              void run(() => props.groups.create(draft.name, {
                description: draft.description,
                ...(draft.avatar === undefined ? {} : { avatar: draft.avatar }),
                ...(accent === undefined ? {} : { accent }),
              }), closeCreate);
            }} />
      </WorkspaceDetail></Show>
      <Show when={selected()?.id} keyed>{selectedId => {
        // keyed by id with the last group kept, so closing the detail never reads a stale value mid-update.
        let last = selected() as Group;
        const group = () => {
          const current = list().find(({ group: entry }) => entry.id === selectedId)?.group;
          if (current) last = current;
          return last;
        };
        return <WorkspaceDetail>
        <section class="hx-flow hx-group-panel__detail" data-back-layout aria-label={t("groups-detail")}>
          <BackButton label={t("groups-back")} onClick={back} />
          <HxPresentationCard card={group()} heading kindLabel={t("presentation-card-group")} />
          <Show when={props.showChatUnavailable || canOpenChat(group().id)}>
            <div><Button variant={canOpenChat(group().id) ? "primary" : "secondary"}
              disabled={!canOpenChat(group().id)} onClick={() => props.onOpenChat?.(group())}>
              {t(canOpenChat(group().id) ? "friends-menu-start-conversation" : "chat-group-start-unavailable")}
            </Button></div>
          </Show>
          <Show when={group().createdAt !== undefined ? date(group().createdAt!, "day") : undefined}>
            {when => <p>{t("groups-created-on", { when: when() })}</p>}
          </Show>
          <Show when={owned(group()) && props.groups.setAvatar}>
            <GroupAvatarPicker name={group().name} picture={group().avatar} busy={busy()}
              accent={typeof group().accent === "number" ? accentToHex(group().accent as number) : group().accent as string | undefined}
              onChange={picture => { void run(() => props.groups.setAvatar!(group().id, picture)); }} />
          </Show>
          <Show when={!owned(group())}>
            <p><PersonProfileRef person={group().owner} label={t("groups-owner", { name: group().owner.name })} /></p>
            <Show when={leaveConfirm()} fallback={
              <button type="button" class="hx-button hx-button--danger" disabled={busy()} data-group-action="leave"
                onClick={() => setLeaveConfirm(true)}>{t("groups-leave")}</button>
            }>
              <p>{t("groups-leave-question", { name: group().name })}</p>
              <div class="hx-actions">
                <button type="button" class="hx-button hx-button--secondary" onClick={() => setLeaveConfirm(false)}>{t("groups-stay")}</button>
                <button type="button" class="hx-button hx-button--danger" disabled={busy()}
                  onClick={() => { void run(() => props.groups.leave(group().id), closeDetail); }}>{t("groups-confirm-leave")}</button>
              </div>
            </Show>
          </Show>
          <Show when={owned(group())}>
            <LimitNotice limit="groupMembers" limits={props.limits} current={memberCount(group() as OwnedGroup)} />
            <div class="hx-group-panel__actions" role="group" aria-label={t("groups-actions")}>
              <button type="button" class="hx-button hx-button--secondary" disabled={busy()} aria-expanded={invitePicker()}
                data-tour={invitePicker() ? undefined : "group-invite-picker"}
                onClick={() => setInvitePicker(open => !open)}>{t("groups-invite-someone")}</button>
              <button type="button" class="hx-button hx-button--secondary" disabled={busy()} aria-expanded={renameOpen()}
                onClick={() => { setRenameValue(group().name); setRenameOpen(open => !open); }}>{t("groups-rename")}</button>
              <button type="button" class="hx-button hx-button--danger" disabled={busy()} aria-expanded={deleteConfirm()}
                onClick={() => setDeleteConfirm(open => !open)}>{t("groups-delete")}</button>
            </div>
            <Show when={invitePicker()}>
              <section class="hx-group-panel__invite" aria-label={t("groups-invite-picker")} data-tour="group-invite-picker"
                data-group-action="invite" tabIndex={-1}>
                <h3 class="hx-group-panel__members-title">{t("groups-invite-picker")}</h3>
                <ul class="hx-group-panel__list">
                  <For each={friends().filter(friend => canInvite(group() as OwnedGroup, friend.person.id))}
                    fallback={<li class="hx-group-panel__empty">{t("groups-invite-none")}</li>}>{friend => {
                    const name = () => friend.alias ? `${friend.person.name} (${friend.alias})` : friend.person.name;
                    return <li class="hx-group-panel__member">
                      <Row class="hx-people-row" label={profiles?.friend(friend.person.id) ? t("friends-open-details-for", { name: name() })
                        : name()}
                        leading={<PersonProfileRef person={friend.person} name={name()} avatarOnly presence={friend.presence}
                          avatarClass="hx-people-row__avatar" />}
                        title={<strong class="hx-people-row__name">{name()}</strong>}
                        subtitle={friend.person.bio || friend.person.description}
                        actions={{ primary: () => profiles?.friend(friend.person.id) ? profiles.open(friend.person.id)
                          : void invite(group() as OwnedGroup, friend) }}
                        trailing={<Button variant="primary" class="hx-group-panel__invite-button" disabled={busy()}
                          onClick={() => { void invite(group() as OwnedGroup, friend); }}>{t("groups-send-invite")}</Button>} />
                    </li>;
                  }}</For>
                </ul>
                <button type="button" class="hx-button hx-button--secondary" onClick={() => setInvitePicker(false)}>{t("groups-invite-cancel")}</button>
              </section>
            </Show>
            <Show when={retryTarget() && targetFriend() && targetGroup()}>
              <button type="button" class="hx-button hx-button--secondary" disabled={busy()}
                onClick={() => { const current = targetFriend(); const selectedGroup = targetGroup(); if (current && selectedGroup) void invite(selectedGroup, current); }}>
                {t("groups-invite-retry")}
              </button>
            </Show>
            <Show when={renameOpen()}>
              <form class="hx-group-panel__form" onSubmit={event => {
                event.preventDefault();
                void run(() => props.groups.rename(group().id, renameValue().trim()), () => setRenameOpen(false));
              }}>
                <label>{t("groups-name")}<input data-group-action="rename" value={renameValue()}
                  onInput={event => setRenameValue(event.currentTarget.value)} required /></label>
                <div class="hx-actions">
                  <button type="button" class="hx-button hx-button--secondary" onClick={() => setRenameOpen(false)}>{t("groups-invite-cancel")}</button>
                  <button type="submit" class="hx-button hx-button--primary" disabled={busy() || !renameValue().trim()}>{t("groups-rename-save")}</button>
                </div>
              </form>
            </Show>
            <Show when={deleteConfirm()}>
              <section class="hx-flow-notice" aria-label={t("groups-delete")}>
                <p>{t("groups-delete-question", { name: group().name })}</p>
                <div class="hx-actions">
                  <button type="button" class="hx-button hx-button--secondary" onClick={() => setDeleteConfirm(false)}>{t("groups-delete-cancel")}</button>
                  <button type="button" class="hx-button hx-button--danger" disabled={busy()} data-group-action="delete"
                    onClick={() => { void run(() => props.groups.delete(group().id), closeDetail); }}>{t("groups-delete-confirm")}</button>
                </div>
              </section>
            </Show>
            <For each={(group() as OwnedGroup).pendingInvites}>
              {invitation => <p class="hx-group-panel__pending">{t("groups-invitation-pending", { name: invitation.person.name })}</p>}
            </For>
            <section class="hx-group-panel__members" aria-labelledby={`${detailId}-members`}>
              <h3 id={`${detailId}-members`} class="hx-group-panel__members-title">
                {t("groups-members")} <span class="hx-group-panel__member-count">{(group() as OwnedGroup).members.length}</span>
              </h3>
              <SearchField label={t("groups-members-search")} value={memberQuery()} onValueChange={setMemberQuery} />
              <ul class="hx-group-panel__list" aria-labelledby={`${detailId}-members`}>
                <For each={visibleMembers(group() as OwnedGroup)} fallback={<li class="hx-group-panel__empty">{t("groups-members-no-match")}</li>}>{member => {
                  const friend = () => friends().find(entry => entry.person.id === member.person.id);
                  const removable = () => member.person.id !== group().owner.id;
                  const remove: MenuAction = {
                    id: "remove", label: t("groups-remove-member", { name: member.person.name }), danger: true, icon: "close",
                    get disabled() { return busy(); },
                    onSelect: () => setRemoveTarget(member.person.id),
                  };
                  return <li class="hx-group-panel__member" data-member={member.person.id}>
                    <Row class="hx-people-row" title={<PersonProfileRef person={member.person} presence={friend()?.presence}
                      avatarClass="hx-people-row__avatar" label={<strong class="hx-people-row__name">{member.person.name}</strong>} />}
                      subtitle={t(`groups-role-${member.role}`)}
                      label={profiles?.friend(member.person.id) ? t("friends-open-details-for", { name: member.person.name })
                        : t("groups-member-actions", { name: member.person.name })}
                      disabled={!removable() && !profiles?.friend(member.person.id)}
                      actions={{
                        primary: () => profiles?.friend(member.person.id) ? profiles.open(member.person.id) : openMemberMenu(member.person.id),
                        menu: removable() ? [remove] : undefined,
                        swipe: removable() ? remove : undefined,
                      }} />
                    <Show when={removeTarget() === member.person.id}>
                      <ConfirmRemoval name={member.person.name} detail={t("groups-remove-member-detail")}
                        onCancel={() => setRemoveTarget(undefined)}
                        onConfirm={() => {
                          const key = parsePeerKey(member.person.id);
                          setRemoveTarget(undefined);
                          if (key.ok) void run(() => props.groups.removeMember(group().id, key.peer_key));
                          else {
                            console.error("cannot remove a member with an invalid peer id");
                            setError("failed");
                          }
                        }} />
                    </Show>
                  </li>;
                }}</For>
              </ul>
            </section>
          </Show>
        </section>
      </WorkspaceDetail>;
      }}</Show>
    </div>
  );
}
