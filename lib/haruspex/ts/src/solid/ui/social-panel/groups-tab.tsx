import { createSignal, For, Show } from "solid-js";
import { accentFromHex } from "../../../state/accent-color.js";
import type { FriendListViewModel, FriendView } from "../../../panel/view-models/friend-list.js";
import type { GroupResult, PeerGroups, PeerGroupsSnapshot } from "../../../peer/groups.js";
import { parsePeerKey } from "../../../identity/index.js";
import { CreateGroup } from "../groups/create-group.jsx";
import { GroupList } from "../groups/group-access.jsx";
import { useT } from "../i18n/context.jsx";
import { PersonRow } from "../people/person-row.jsx";
import { HxPresentationCard } from "../presentation/index.js";
import { ConfirmRemoval } from "../shared/confirm-removal.jsx";

type OwnedGroup = PeerGroupsSnapshot["owned"][number];
type MemberGroup = PeerGroupsSnapshot["memberOf"][number];
type Group = OwnedGroup | MemberGroup;

export function GroupsTab(props: {
  snapshot: PeerGroupsSnapshot;
  friends: FriendListViewModel;
  groups: PeerGroups;
  selectedId: () => string | undefined;
  onSelectedIdChange: (id: string | undefined) => void;
}) {
  const t = useT();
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
  let root: HTMLDivElement | undefined;

  const selected = () => [...props.snapshot.owned, ...props.snapshot.memberOf].find(group => group.id === props.selectedId());
  const owned = (group: Group): group is OwnedGroup => props.snapshot.owned.some(item => item.id === group.id);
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
  const invite = async (group: OwnedGroup, friend: FriendView) => {
    const key = parsePeerKey(friend.person.id);
    if (!key.ok) {
      console.error("cannot invite a friend with an invalid peer id");
      setError("failed");
      return;
    }
    const sent = await run(() => props.groups.invite(group.id, key.peer_key), () => setInvitePicker(false));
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
  };
  const back = () => {
    closeDetail();
    queueMicrotask(() => root?.querySelector<HTMLElement>('[aria-current="true"]')?.closest<HTMLElement>('[role="listitem"]')?.focus());
  };
  return (
    <div class="hx-flow" ref={el => { root = el; }}>
      <Show when={errorText()}>{message => <p role="alert">{message()}</p>}</Show>
      <Show when={selected()} fallback={
        <>
          <For each={props.snapshot.invites}>{invitation => (
            <section class="hx-flow-notice" aria-label={t("groups-invitation-from", { name: invitation.group.owner.name })}>
              <HxPresentationCard card={invitation.group} />
              <p>{t("groups-owner", { name: invitation.group.owner.name })}</p>
              <div class="hx-flow__actions">
                <button type="button" class="hx-button hx-button--primary" data-tour="group-invitation-accept"
                  disabled={busy()} onClick={() => { void run(() => props.groups.respondToInvite(invitation.id, "accept")); }}>
                  {t("groups-invitation-accept")}
                </button>
                <button type="button" class="hx-button hx-button--secondary" disabled={busy()}
                  onClick={() => { void run(() => props.groups.respondToInvite(invitation.id, "decline")); }}>
                  {t("groups-invitation-decline")}
                </button>
              </div>
            </section>
          )}</For>
          <CreateGroup open={props.snapshot.owned.length + props.snapshot.memberOf.length === 0} withAccent
            status={busy() ? "saving" : undefined}
            onCreate={draft => {
              const accent = accentFromHex(draft.accent ?? "");
              return run(() => props.groups.create(draft.name, {
                description: draft.description,
                ...(accent === undefined ? {} : { accent }),
              }));
            }} />
          <GroupList groups={[...props.snapshot.owned, ...props.snapshot.memberOf]} selectedId={lastOpened()}
            onOpen={id => { setLastOpened(id); props.onSelectedIdChange(id); }} />
        </>
      }>{group => (
        <section class="hx-flow" aria-label={t("groups-detail")}>
          <div class="hx-flow__actions">
            <button type="button" class="hx-button hx-button--secondary" onClick={back}>{t("groups-back")}</button>
          </div>
          <HxPresentationCard card={group()} heading kindLabel={t("presentation-card-group")} />
          <Show when={!owned(group())}>
            <p>{t("groups-owner", { name: group().owner.name })}</p>
            <Show when={leaveConfirm()} fallback={
              <button type="button" class="hx-button hx-button--danger" disabled={busy()}
                onClick={() => setLeaveConfirm(true)}>{t("groups-leave")}</button>
            }>
              <p>{t("groups-leave-question", { name: group().name })}</p>
              <div class="hx-flow__actions">
                <button type="button" class="hx-button hx-button--danger" disabled={busy()}
                  onClick={() => { void run(() => props.groups.leave(group().id), closeDetail); }}>{t("groups-confirm-leave")}</button>
                <button type="button" class="hx-button hx-button--secondary" onClick={() => setLeaveConfirm(false)}>{t("groups-stay")}</button>
              </div>
            </Show>
          </Show>
          <Show when={owned(group())}>
            <h3>{t("groups-members")}</h3>
            <ul class="hx-group-panel__list">
              <For each={(group() as OwnedGroup).members}>{member => (
                <li class="hx-group-panel__row">
                  <PersonRow person={member.person} presence={friends().find(friend => friend.person.id === member.person.id)?.presence} />
                  <span>{t(`groups-role-${member.role}`)}</span>
                  <Show when={member.person.id !== group().owner.id}>
                    <Show when={removeTarget() === member.person.id} fallback={
                      <button type="button" class="hx-button hx-button--danger" disabled={busy()}
                        aria-label={t("groups-remove-member", { name: member.person.name })}
                        onClick={() => setRemoveTarget(member.person.id)}>{t("devices-remove")}</button>
                    }>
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
                  </Show>
                </li>
              )}</For>
            </ul>
            <Show when={!invitePicker()} fallback={
              <section class="hx-flow-notice" aria-label={t("groups-invite-picker")} data-tour="group-invite-picker">
                <h3>{t("groups-invite-picker")}</h3>
                <For each={friends().filter(friend =>
                  !(group() as OwnedGroup).members.some(member => member.person.id === friend.person.id) &&
                  !(group() as OwnedGroup).pendingInvites.some(invitation => invitation.person.id === friend.person.id)
                )} fallback={<p>{t("groups-invite-none")}</p>}>{friend => (
                  <div class="hx-group-panel__row">
                    <PersonRow person={friend.alias ? { ...friend.person, name: friend.alias } : friend.person} presence={friend.presence} />
                    <button type="button" class="hx-button hx-button--primary" disabled={busy()}
                      onClick={() => { void invite(group() as OwnedGroup, friend); }}>{t("groups-send-invite")}</button>
                  </div>
                )}</For>
                <button type="button" class="hx-button hx-button--secondary" onClick={() => setInvitePicker(false)}>{t("groups-invite-cancel")}</button>
              </section>
            }>
              <button type="button" class="hx-button hx-button--secondary" data-tour="group-invite-picker"
                disabled={busy()} onClick={() => setInvitePicker(true)}>{t("groups-invite-someone")}</button>
            </Show>
            <Show when={retryTarget() && targetFriend() && targetGroup()}>
              <button type="button" class="hx-button hx-button--secondary" disabled={busy()}
                onClick={() => { const current = targetFriend(); const selectedGroup = targetGroup(); if (current && selectedGroup) void invite(selectedGroup, current); }}>
                {t("groups-invite-retry")}
              </button>
            </Show>
            <Show when={!renameOpen()} fallback={
              <form onSubmit={event => {
                event.preventDefault();
                void run(() => props.groups.rename(group().id, renameValue().trim()), () => setRenameOpen(false));
              }}>
                <label>{t("groups-name")}<input value={renameValue()} onInput={event => setRenameValue(event.currentTarget.value)} required /></label>
                <div class="hx-flow__actions">
                  <button type="submit" class="hx-button hx-button--primary" disabled={busy() || !renameValue().trim()}>{t("groups-rename-save")}</button>
                  <button type="button" class="hx-button hx-button--secondary" onClick={() => setRenameOpen(false)}>{t("groups-invite-cancel")}</button>
                </div>
              </form>
            }>
              <button type="button" class="hx-button hx-button--secondary" disabled={busy()}
                onClick={() => { setRenameValue(group().name); setRenameOpen(true); }}>{t("groups-rename")}</button>
            </Show>
            <Show when={!deleteConfirm()} fallback={
              <section class="hx-flow-notice" aria-label={t("groups-delete")}>
                <p>{t("groups-delete-question", { name: group().name })}</p>
                <div class="hx-flow__actions">
                  <button type="button" class="hx-button hx-button--danger" disabled={busy()}
                    onClick={() => { void run(() => props.groups.delete(group().id), closeDetail); }}>{t("groups-delete-confirm")}</button>
                  <button type="button" class="hx-button hx-button--secondary" onClick={() => setDeleteConfirm(false)}>{t("groups-delete-cancel")}</button>
                </div>
              </section>
            }>
              <button type="button" class="hx-button hx-button--danger" disabled={busy()}
                onClick={() => setDeleteConfirm(true)}>{t("groups-delete")}</button>
            </Show>
            <For each={(group() as OwnedGroup).pendingInvites}>
              {invitation => <p>{t("groups-invitation-pending", { name: invitation.person.name })}</p>}
            </For>
          </Show>
        </section>
      )}</Show>
    </div>
  );
}
