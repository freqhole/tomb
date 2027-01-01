import { createMemo, createSignal, createUniqueId, For, Match, Show, Switch, useContext } from "solid-js";
import { APP_ICON_MAX_CHARS } from "../../../panel/view-models/consent.js";
import type { FriendView } from "../../../panel/view-models/friend-list.js";
import { AccessRequest } from "../access/access-request.jsx";
import { useDateFormatter, useT } from "../i18n/context.jsx";
import { AccordionSection } from "../patterns/accordion-section/index.jsx";
import type { MenuAction } from "../patterns/menu/index.jsx";
import { PillBar } from "../patterns/pill-bar/index.jsx";
import { Row } from "../patterns/row/index.jsx";
import { SearchField } from "../patterns/search-field/index.jsx";
import { PersonProfiles } from "../people/person-profile-ref.jsx";
import { HxPresentationCard } from "../presentation/index.js";
import { BackButton, Button, Icon, IconButton, TextField } from "../primitives/index.js";
import { StorageDatasetSizes, StorageUsageBar } from "../relays/storage-usage.jsx";
import { ToggleRow } from "../settings/toggle-row.jsx";
import { ConfirmRemoval } from "../shared/confirm-removal.jsx";
import { inviteExpiry, inviteRoles, memberRoles, type AppDirectory, type AppInviteStatus, type AppInviteView, type AppView } from "./app-directory.js";
import { AppInviteSheet, roleLabel } from "./app-invite-sheet.jsx";
import { AppKnockCard } from "./app-knock-card.jsx";
import { appCard } from "./app-row.jsx";

const INVITE_STATUSES: readonly AppInviteStatus[] = ["open", "used", "expired", "revoked"];

export type AppDetailActions = Pick<AppDirectory, "onKnock" | "onKnockDecision" | "onUpdate" | "onMemberRole" | "onRemoveMember" | "onCreateInvite" | "onRevokeInvite" | "onChangeInviteRole" | "onSendInvite" | "onRelayUse" | "onRelayHolding" | "onRemoveJoinedApp" | "canClearIcon" | "canSetLifetime" | "requestActionsFor">;

export interface AppDetailProps {
  app: AppView;
  actions?: AppDetailActions;
  /** the username an access request suggests. */
  username?: string;
  /** the viewer's own identity id; their member row offers no actions. */
  selfId?: string;
  /** the viewer's friends; an admin can send an invite to the ones not already in the app. */
  friends?: readonly FriendView[];
  /** maps only verified peer-snapshot friends to canonical identity keys. */
  friendIdentity?: (friend: FriendView) => string | undefined;
  backLabel?: string;
  onBack: () => void;
}

/**
 * one app: what it is, whether you can get in (and a request to, when you cannot), and for its
 * admins the pending requests, its invites, its details and its members.
 */
export function AppDetail(props: AppDetailProps) {
  const t = useT();
  const date = useDateFormatter();
  const id = createUniqueId();
  const profiles = useContext(PersonProfiles);
  const [editing, setEditing] = createSignal(false);
  const [name, setName] = createSignal("");
  const [description, setDescription] = createSignal("");
  const [icon, setIcon] = createSignal<string | null>();
  const [iconError, setIconError] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const [memberAction, setMemberAction] = createSignal<{ appId: string; memberId: string; kind: "remove" | "block" }>();
  const [knockRelay, setKnockRelay] = createSignal(true);
  // an app relays only while it offers a relay and holds for its members.
  const relaying = () => Boolean(props.app.relay?.provides && props.app.relay.holdsForMembers !== false);
  const [inviting, setInviting] = createSignal<AppInviteView | "new">();
  const knocks = () => props.app.knocks ?? [];
  const [ignoringAll, setIgnoringAll] = createSignal(false);
  const ignoreAll = () => knocks().length > 1 && !!props.actions?.onKnockDecision;
  // a few requests read fine inline; past two they fold into an open section, and stay folded
  // while the admin works through them so the layout does not jump.
  const foldRequests = createMemo<boolean>(folded => folded || knocks().length > 2, false);
  const [requestsOpen, setRequestsOpen] = createSignal(true);
  const ignoreAllButton = () => <Show when={ignoreAll() && !ignoringAll()}>
    <Button variant="ghost" class="hx-app-detail__ignore-all" onClick={() => setIgnoringAll(true)}>{t("apps-requests-ignore-all")}</Button>
  </Show>;
  const requestList = () => <>
    <Show when={ignoreAll() && ignoringAll()}>
      <section class="hx-flow-notice" aria-label={t("apps-requests-ignore-all")}>
        <strong>{t("apps-requests-ignore-all-question", { count: knocks().length })}</strong>
        <p>{t("apps-requests-ignore-all-detail")}</p>
        <div class="hx-actions">
          <Button variant="secondary" onClick={() => setIgnoringAll(false)}>{t("apps-edit-cancel")}</Button>
          <Button variant="danger" onClick={() => {
            setIgnoringAll(false);
            for (const knock of knocks()) props.actions?.onKnockDecision?.(props.app.id, knock.id, "ignore");
          }}>{t("apps-requests-ignore-all")}</Button>
        </div>
      </section>
    </Show>
    <For each={knocks()} fallback={<p class="hx-app-detail__empty">{t("apps-requests-none")}</p>}>{knock => (
      <AppKnockCard app={props.app.name} knock={knock}
        roles={[...memberRoles(props.app.roles)].reverse()} lifetime={(props.actions?.requestActionsFor?.(props.app.id) ?? props.actions)?.canSetLifetime}
        onDecision={props.actions?.onKnockDecision && ((...decision) => props.actions?.onKnockDecision?.(props.app.id, knock.id, ...decision))} />
    )}</For>
  </>;
  // requests stay open; invites and members fold away until wanted.
  const [invitesOpen, setInvitesOpen] = createSignal(false);
  const [membersOpen, setMembersOpen] = createSignal(false);
  const [inviteQuery, setInviteQuery] = createSignal("");
  const [inviteFilter, setInviteFilter] = createSignal<AppInviteStatus[]>([]);
  const invites = () => props.app.invites ?? [];
  const openInvites = () => invites().filter(invite => invite.status === "open").length;
  const shownInvites = createMemo(() => {
    const needle = inviteQuery().trim().toLocaleLowerCase();
    return invites().filter(invite => (!inviteFilter().length || inviteFilter().includes(invite.status)) && (!needle
      || [roleLabel(t, invite.role), ...invite.joined?.map(person => person.name) ?? []].some(text => text.toLocaleLowerCase().includes(needle))));
  });
  const inviteSubtitle = (invite: AppInviteView) => {
    if (invite.status !== "open") return t(`apps-invite-status-${invite.status}`);
    const used = invite.maxUses ? t("apps-invite-used-of", { used: invite.uses, max: invite.maxUses }) : t("apps-invite-used", { used: invite.uses });
    const expiry = inviteExpiry(invite);
    return expiry === undefined ? used : `${used} · ${t("apps-invite-expires-on", { date: date(expiry) })}`;
  };
  const admin = () => props.app.access === "admin";
  const appInviteRoles = () => inviteRoles(props.app.roles).filter(role => role === "viewer" || role === "member");
  const canCreateInvite = () => Boolean(props.actions?.onCreateInvite && appInviteRoles().length);
  const inviteAction = () => {
    const current = inviting();
    return current && (current !== "new" || canCreateInvite()) ? props.actions?.onCreateInvite : undefined;
  };
  const members = createMemo(() => {
    const needle = query().trim().toLocaleLowerCase();
    const all = props.app.members ?? [];
    return needle ? all.filter(member => [member.person.name, profiles?.friend(member.person.id)?.alias]
      .some(text => text?.toLocaleLowerCase().includes(needle))) : all;
  });
  const startEdit = () => {
    setName(props.app.name);
    setDescription(props.app.description ?? "");
    setIcon(undefined);
    setIconError(false);
    setEditing(true);
    queueMicrotask(() => root?.querySelector<HTMLElement>('[data-app-field="name"] input, input[data-app-field="name"]')?.focus());
  };
  const stopEdit = () => {
    setEditing(false);
    queueMicrotask(() => root?.querySelector<HTMLElement>(".hx-app-detail__edit")?.focus());
  };
  const pickIcon = (file: File | undefined) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const url = typeof reader.result === "string" ? reader.result : "";
      const fits = url.length > 0 && url.length <= APP_ICON_MAX_CHARS;
      setIconError(!fits);
      if (fits) setIcon(url);
    };
    reader.readAsDataURL(file);
  };
  const previewIcon = () => icon() === null ? undefined : icon() ?? props.app.icon;
  let root: HTMLElement | undefined;
  const knockStatus = () => props.app.access === "pending" ? "pending" as const : "draft" as const;

  return (
    <Show when={inviteAction()} fallback={
    <Show when={editing() && props.actions?.onUpdate} fallback={
    <section ref={element => { root = element; }} class="hx-app-detail" data-back-layout aria-labelledby={`${id}-name`}>
      <BackButton class="hx-app-detail__back" label={props.backLabel ?? t("apps-back")} onClick={() => props.onBack()} />
      <div class="hx-app-detail__top">
        <HxPresentationCard card={appCard(props.app)} heading nameId={`${id}-name`} kindLabel={t("apps-kind")} class="hx-app-detail__header">
          <Show when={admin() && props.actions?.onUpdate && !editing()}>
            <Button variant="secondary" class="hx-app-detail__edit" onClick={startEdit}>{t("apps-edit")}</Button>
          </Show>
        </HxPresentationCard>
      </div>
      <Show when={props.app.authority}>{authority => <p>{t("apps-authority", { name: authority() })}</p>}</Show>
      <Show when={props.app.error}>{error => <p role="alert" class="hx-app-detail__error">{error()}</p>}</Show>
      <Show when={props.app.inviteError}><p role="alert" class="hx-app-detail__error">{t("apps-invites-load-failed")}</p></Show>

      <Switch>
        <Match when={props.app.access === "admin" || props.app.access === "member"}>
          <Show when={!admin()}><p class="hx-app-detail__status" role="status">{t("apps-access-member")}</p></Show>
        </Match>
        <Match when={props.app.access === "pending" && props.app.authority}>
          <p class="hx-app-detail__status" role="status">{t("access-knock-pending")}</p>
        </Match>
        <Match when={props.app.access === "waiting"}>
          <p class="hx-app-detail__status" role="status">{t("apps-access-waiting")}</p>
        </Match>
        <Match when={props.actions?.onKnock}>{knock => (
          <AccessRequest resource={props.app.name} name={props.username ?? ""} status={knockStatus()}
            onSubmit={(username, message) => knock()(props.app.id, { username, message, ...props.app.relay ? { useRelay: knockRelay() } : {} })}>
            <Show when={props.app.relay}>
              <ToggleRow label={t("apps-relay-use")} help={t("apps-relay-use-help", { app: props.app.name })} checked={knockRelay()} onChange={setKnockRelay} />
            </Show>
          </AccessRequest>
        )}</Match>
        <Match when={!props.app.description}><p class="hx-app-detail__status">{t("apps-no-details")}</p></Match>
      </Switch>
      {/* a relay choice outlives a pause in relaying. */}
      <Show when={(admin() || props.app.access === "member" || props.app.access === "pending" && props.app.authority) &&
        props.app.relay && (relaying() || props.app.relayUse) ? props.app.relay : undefined}>{relay => <>
        <ToggleRow label={t("apps-relay-use")} help={t("apps-relay-use-help", { app: props.app.name })} checked={props.app.relayUse !== "off"} disabled={!props.actions?.onRelayUse}
          description={relaying() ? undefined : t("apps-relay-not-providing", { app: props.app.name })}
          onChange={use => props.actions?.onRelayUse?.(props.app.id, use ? "use" : "off")} />
        <Show when={relaying() && relay().retentionDays}>{days => <p class="hx-app-detail__status">{t("apps-relay-retention", { days: days() })}</p>}</Show>
      </>}</Show>
      <Show when={props.app.access === "member" && Boolean(props.app.authority) && props.actions?.onRemoveJoinedApp}>{remove =>
        <Button variant="secondary" onClick={async () => { if (await remove()(props.app.id)) props.onBack(); }}>{t("apps-remove-joined")}</Button>
      }</Show>

      <Show when={admin()}>
      {/* everything below is the app's own settings, only for its admins. */}
      <section class="hx-app-detail__admin" aria-labelledby={`${id}-admin`}>
      <h3 id={`${id}-admin`} class="hx-app-detail__admin-title">{t("apps-admin")}</h3>
      <Show when={props.app.relay}>{relay => (
        <section class="hx-app-detail__section" aria-label={t("apps-relay-holding")}>
          <ToggleRow label={t("apps-relay-hold")} help={t("apps-relay-hold-help", { app: props.app.name })}
            classes={{ label: "hx-app-detail__setting-label" }} checked={relay().holdsForMembers ?? false} disabled={!props.actions?.onRelayHolding}
            onChange={holds => props.actions?.onRelayHolding?.(props.app.id, holds)} />
          <Show when={relay().storage}>{storage => <>
            <StorageUsageBar used={storage().used} allowed={storage().allowed} />
            <StorageDatasetSizes datasets={storage().datasets} />
          </>}</Show>
        </section>
      )}</Show>

        <Show when={foldRequests()} fallback={
          <section class="hx-app-detail__section" aria-labelledby={`${id}-requests`}>
            <div class="hx-app-detail__header-row">
              <h4 id={`${id}-requests`} class="hx-app-detail__title">
                {t("apps-requests")} <span class="hx-app-detail__count">({knocks().length})</span>
              </h4>
              {ignoreAllButton()}
            </div>
            {requestList()}
          </section>
        }>
          <div class="hx-app-detail__section">
            <AccordionSection region headingLevel={4} title={t("apps-requests")} count={knocks().length}
              expanded={requestsOpen()} onExpandedChange={setRequestsOpen} actions={ignoreAllButton()}>
              <div class="hx-app-detail__panel">{requestList()}</div>
            </AccordionSection>
          </div>
        </Show>

        <Show when={canCreateInvite() || invites().length}>
          <div class="hx-app-detail__section">
            <AccordionSection region headingLevel={4} title={t("apps-invites")} count={openInvites()}
              countLabel={t("apps-invites-open", { count: openInvites() })} expanded={invitesOpen()} onExpandedChange={setInvitesOpen}
              actions={canCreateInvite() && <Button variant="ghost" class="hx-app-detail__new-invite" onClick={() => setInviting("new")}>
                <Icon name="plus" /> {t("apps-invite-add")}
              </Button>}>
              <div class="hx-app-detail__panel">
                <Show when={invites().length > 1}>
                  <SearchField label={t("apps-invites-search")} value={inviteQuery()} onValueChange={setInviteQuery} />
                  <PillBar<AppInviteStatus> label={t("apps-invites-filter")} multiple selected={inviteFilter()} onSelectionChange={setInviteFilter}
                    options={INVITE_STATUSES.filter(status => invites().some(invite => invite.status === status))
                      .map(status => ({ id: status, label: t(`apps-invite-filter-${status}`) }))} />
                </Show>
                <ul class="hx-app-detail__list" aria-label={t("apps-invites")}>
                  <For each={shownInvites()} fallback={<li class="hx-app-detail__empty">{t(invites().length ? "apps-invites-no-match" : "apps-invites-none")}</li>}>{invite => {
                    const role = () => roleLabel(t, invite.role);
                    const open = () => invite.status === "open";
                    const recipient = () => invite.recipient && props.friends?.find(friend =>
                      props.friendIdentity?.(friend) === invite.recipient)?.person.name;
                    const revoke = (): MenuAction | undefined => open() && props.actions?.onRevokeInvite ? {
                      id: "revoke", label: t("apps-invite-revoke"), danger: true, icon: "close",
                      onSelect: () => { void Promise.resolve(props.actions?.onRevokeInvite?.(props.app.id, invite.id)).catch(() => undefined); },
                    } : undefined;
                    return <li class="hx-app-detail__member" data-invite={invite.id} data-status={invite.status}>
                      <Row title={<strong>{t("apps-invite-row", { role: role() })}</strong>} subtitle={inviteSubtitle(invite)}
                        detail={invite.recipient ? recipient() ? t("apps-invite-only-for", { name: recipient()! }) : t("apps-invite-only-friend")
                          : invite.joined?.length ? t("apps-invite-joined", { names: invite.joined.map(person => person.name).join(", ") }) : undefined}
                        label={open() ? t("apps-invite-share", { role: role() }) : undefined}
                        disabled={!open()}
                        actions={{ primary: () => { if (open()) setInviting(invite); }, menu: revoke() ? [revoke()!] : undefined, swipe: revoke() }} />
                    </li>;
                  }}</For>
                </ul>
              </div>
            </AccordionSection>
          </div>
        </Show>

        <div class="hx-app-detail__section">
          <AccordionSection region headingLevel={4} title={t("apps-members")} count={props.app.members?.length ?? 0}
            maxCount={props.app.members?.length} expanded={membersOpen()} onExpandedChange={setMembersOpen}>
          <div class="hx-app-detail__panel">
          <SearchField label={t("apps-members-search")} value={query()} onValueChange={setQuery} />
          <ul class="hx-app-detail__list" aria-label={t("apps-members")}>
            <For each={members()} fallback={<li class="hx-app-detail__empty">{t("apps-members-no-match")}</li>}>{member => {
              const memberId = createUniqueId();
              const editable = () => member.role !== "root" && member.person.id !== props.selfId;
              const friend = () => profiles?.friend(member.person.id);
              const remove = () => editable() && props.actions?.onRemoveMember;
              const roleSelect = () => editable() && props.actions?.onMemberRole;
              const block = () => member.role !== "blocked" && props.app.roles?.blocked !== undefined && roleSelect();
              const pending = () => {
                const action = memberAction();
                return action?.appId === props.app.id && action.memberId === member.person.id ? action.kind : undefined;
              };
              const start = (kind: "remove" | "block") => setMemberAction({ appId: props.app.id, memberId: member.person.id, kind });
              const end = () => setMemberAction(undefined);
              const blockLabel = () => t("requests-action-block");
              const blockedLabel = () => t("requests-status-blocked");
              return <li class="hx-app-detail__member" data-member={member.person.id}>
                {/* a plain row: no profile flyout on hover or click; the controls are the point here. */}
                <Row class="hx-people-row" disabled
                  leading={<HxPresentationCard card={friend()?.person ?? member.person} avatarOnly presence={friend()?.presence} class="hx-people-row__avatar" />}
                  title={<strong class="hx-people-row__name" id={`${memberId}-name`}>{member.person.name}</strong>}
                  subtitle={roleSelect() ? undefined : member.role === "blocked" ? blockedLabel() : roleLabel(t, member.role === "root" ? "admin" : member.role)}
                  trailing={<Show when={roleSelect() || remove()}>
                    <div class="hx-app-detail__member-controls">
                      {/* the role saves as soon as it changes. */}
                      <Show when={roleSelect()}>{change => (
                        <select class="hx-app-detail__role" aria-label={t("apps-member-role", { name: member.person.name })}
                          onChange={event => change()(props.app.id, member.person.id, event.currentTarget.value)}>
                          <Show when={member.role === "blocked"}><option value="blocked" disabled selected>{blockedLabel()}</option></Show>
                          <For each={memberRoles(props.app.roles)}>{role => <option value={role} selected={role === member.role}>{roleLabel(t, role)}</option>}</For>
                        </select>
                      )}</Show>
                      <Show when={block()}>
                        <Button variant="ghost" id={`${memberId}-block`} aria-describedby={`${memberId}-name`} onClick={() => start("block")}>{blockLabel()}</Button>
                      </Show>
                      <Show when={remove()}>
                        <IconButton icon="close" class="hx-app-detail__remove" label={t("apps-remove-member", { name: member.person.name })}
                          onClick={() => start("remove")} />
                      </Show>
                    </div>
                  </Show>}
                  actions={{ primary: () => undefined }} />
                <Show when={pending() === "remove" && remove()}>{remove => (
                  <ConfirmRemoval name={member.person.name} detail={t("apps-remove-member-detail")}
                    onCancel={end} onConfirm={() => { remove()(props.app.id, member.person.id); end(); }} />
                )}</Show>
                <Show when={pending() === "block" && block()}>{change => (
                  <section class="hx-flow-notice" aria-labelledby={`${memberId}-block ${memberId}-name`}>
                    <p>{t("apps-remove-member-detail")}</p>
                    <div class="hx-actions">
                      <Button variant="secondary" onClick={end}>{t("apps-edit-cancel")}</Button>
                      <Button variant="danger" onClick={() => { change()(props.app.id, member.person.id, "blocked"); end(); }}>{blockLabel()}</Button>
                    </div>
                  </section>
                )}</Show>
              </li>;
            }}</For>
          </ul>
          </div>
          </AccordionSection>
        </div>
      </section>
      </Show>
    </section>
    }>{update => (
      // editing takes over the whole view; back cancels.
      <section ref={element => { root = element; }} class="hx-app-detail" data-back-layout aria-labelledby={`${id}-edit`}>
        <BackButton class="hx-app-detail__back" label={t("apps-edit-cancel")} onClick={stopEdit} />
        <h2 id={`${id}-edit`} class="hx-app-detail__edit-title">{t("apps-edit")}</h2>
        <form class="hx-app-detail__form" onSubmit={event => {
          event.preventDefault();
          if (!name().trim()) return;
          update()(props.app.id, { name: name().trim(), description: description().trim(), ...icon() !== undefined ? { icon: icon() } : {} });
          stopEdit();
        }}>
          <TextField label={t("apps-edit-name")} value={name()} required maxLength={64} data-app-field="name"
            onInput={event => setName(event.currentTarget.value)} />
          <div class="hx-app-detail__field">
            <label class="hx-app-detail__label" for={`${id}-description`}>{t("apps-edit-description")}</label>
            <textarea id={`${id}-description`} class="hx-app-detail__textarea" rows={3} maxLength={280} value={description()}
              onInput={event => setDescription(event.currentTarget.value)} />
          </div>
          <div class="hx-app-detail__field" role="group" aria-labelledby={`${id}-icon`}>
            <span id={`${id}-icon`} class="hx-app-detail__label">{t("apps-edit-icon")}</span>
            <div class="hx-app-detail__icon">
              <HxPresentationCard card={appCard({ name: name() || props.app.name, icon: previewIcon() })} avatarOnly class="hx-app-detail__icon-preview" />
              <label class="hx-button hx-button--secondary hx-app-detail__icon-pick">
                {t("apps-edit-icon-pick")}
                <input type="file" accept="image/*" onChange={event => pickIcon(event.currentTarget.files?.[0])} />
              </label>
              <Show when={previewIcon() && props.actions?.canClearIcon !== false}>
                <Button variant="ghost" onClick={() => { setIcon(null); setIconError(false); }}>{t("apps-edit-icon-remove")}</Button>
              </Show>
            </div>
            <Show when={iconError()}><p role="alert" class="hx-app-detail__error">{t("apps-edit-icon-too-large")}</p></Show>
          </div>
          <div class="hx-actions">
            <Button variant="secondary" onClick={stopEdit}>{t("apps-edit-cancel")}</Button>
            <button type="submit" class="hx-button hx-button--primary" disabled={!name().trim()}>{t("apps-edit-save")}</button>
          </div>
        </form>
      </section>
    )}</Show>
    }>{create => (
      <AppInviteSheet app={props.app.name} invite={inviting() === "new" ? undefined : inviting() as AppInviteView}
        onCreate={draft => create()(props.app.id, draft)} onClose={() => setInviting(undefined)}
        roles={appInviteRoles()}
        onRevoke={props.actions?.onRevokeInvite && (inviteId => props.actions?.onRevokeInvite?.(props.app.id, inviteId))}
        onChangeRole={props.actions?.onChangeInviteRole && ((inviteId, role) => props.actions?.onChangeInviteRole?.(props.app.id, inviteId, role) ?? Promise.resolve())}
        friends={props.friends?.filter(friend => !props.app.members?.some(member => member.person.id === friend.person.id))}
        friendIdentity={props.friendIdentity}
        onSend={props.actions?.onSendInvite && (send => (inviteId, friendId) => send(props.app.id, inviteId, friendId))(props.actions.onSendInvite)} />
    )}</Show>
  );
}
