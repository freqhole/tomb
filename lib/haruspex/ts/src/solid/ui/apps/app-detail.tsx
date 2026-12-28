import { createMemo, createSignal, createUniqueId, For, Match, Show, Switch, useContext } from "solid-js";
import { APP_ICON_MAX_CHARS } from "../../../panel/view-models/consent.js";
import { AccessRequest } from "../access/access-request.jsx";
import { useT } from "../i18n/context.jsx";
import type { MenuAction } from "../patterns/menu/index.jsx";
import { Row } from "../patterns/row/index.jsx";
import { SearchField } from "../patterns/search-field/index.jsx";
import { PersonProfileRef, PersonProfiles } from "../people/person-profile-ref.jsx";
import { HxPresentationCard } from "../presentation/index.js";
import { BackButton, Button, TextField } from "../primitives/index.js";
import { StorageDatasetSizes, StorageUsageBar } from "../relays/storage-usage.jsx";
import { ToggleRow } from "../settings/toggle-row.jsx";
import { ConfirmRemoval } from "../shared/confirm-removal.jsx";
import type { AppDirectory, AppView } from "./app-directory.js";
import { AppKnockCard } from "./app-knock-card.jsx";
import { appCard } from "./app-row.jsx";

export type AppDetailActions = Pick<AppDirectory, "onKnock" | "onKnockDecision" | "onUpdate" | "onMemberRole" | "onRemoveMember" | "onRelayUse" | "onRelayHolding" | "canClearIcon">;

export interface AppDetailProps {
  app: AppView;
  actions?: AppDetailActions;
  /** the username an access request suggests. */
  username?: string;
  /** the viewer's own identity id; their member row offers no actions. */
  selfId?: string;
  backLabel?: string;
  onBack: () => void;
}

/**
 * one app: what it is, whether you can get in (and a request to, when you cannot), and for its
 * admins the pending requests, its details and its members.
 */
export function AppDetail(props: AppDetailProps) {
  const t = useT();
  const id = createUniqueId();
  const profiles = useContext(PersonProfiles);
  const [editing, setEditing] = createSignal(false);
  const [name, setName] = createSignal("");
  const [description, setDescription] = createSignal("");
  const [icon, setIcon] = createSignal<string | null>();
  const [iconError, setIconError] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const [removeTarget, setRemoveTarget] = createSignal<string>();
  const [knockRelay, setKnockRelay] = createSignal(true);
  const admin = () => props.app.access === "admin";
  const knocks = () => props.app.knocks ?? [];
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
  // members without a profile to open still offer their actions from a plain click.
  const openMemberMenu = (personId: string) => {
    const trigger = root?.querySelector<HTMLElement>(`[data-member="${CSS.escape(personId)}"] [data-row-trigger]`);
    const box = trigger?.getBoundingClientRect();
    if (trigger && box) trigger.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true, clientX: box.left + box.width / 2, clientY: box.top + box.height / 2,
    }));
  };
  const knockStatus = () => props.app.access === "pending" ? "pending" as const : "draft" as const;

  return (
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
      <Show when={props.app.error}>{error => <p role="alert" class="hx-app-detail__error">{error()}</p>}</Show>

      <Switch>
        <Match when={props.app.access === "admin" || props.app.access === "member"}>
          <p class="hx-app-detail__status" role="status">{t(admin() ? "apps-access-admin" : "apps-access-member")}</p>
          <Show when={props.app.relay}>{relay => <>
            <ToggleRow label={t("apps-relay-use")} checked={props.app.relayUse !== "off"} disabled={!relay().provides || !props.actions?.onRelayUse}
              description={relay().provides ? undefined : t("apps-relay-not-providing")}
              onChange={use => props.actions?.onRelayUse?.(props.app.id, use ? "use" : "off")} />
            <Show when={relay().retentionDays}>{days => <p class="hx-app-detail__status">{t("apps-relay-retention", { days: days() })}</p>}</Show>
          </>}</Show>
        </Match>
        <Match when={props.actions?.onKnock}>{knock => (
          <AccessRequest resource={props.app.name} name={props.username ?? ""} status={knockStatus()}
            onSubmit={(username, message) => knock()(props.app.id, { username, message, ...props.app.relay ? { useRelay: knockRelay() } : {} })}>
            <Show when={props.app.relay}>
              <ToggleRow label={t("apps-relay-use")} checked={knockRelay()} onChange={setKnockRelay} />
            </Show>
          </AccessRequest>
        )}</Match>
        <Match when={!props.app.description}><p class="hx-app-detail__status">{t("apps-no-details")}</p></Match>
      </Switch>

      <Show when={admin() && props.app.relay}>{relay => (
        <section class="hx-app-detail__section" aria-labelledby={`${id}-holding`}>
          <h3 id={`${id}-holding`} class="hx-app-detail__title">{t("apps-relay-holding")}</h3>
          <ToggleRow label={t("apps-relay-hold")} checked={relay().holdsForMembers ?? false} disabled={!props.actions?.onRelayHolding}
            onChange={holds => props.actions?.onRelayHolding?.(props.app.id, holds)} />
          <Show when={relay().storage}>{storage => <>
            <StorageUsageBar used={storage().used} allowed={storage().allowed} />
            <StorageDatasetSizes datasets={storage().datasets} />
          </>}</Show>
        </section>
      )}</Show>

      <Show when={admin()}>
        <section class="hx-app-detail__section" aria-labelledby={`${id}-requests`}>
          <h3 id={`${id}-requests`} class="hx-app-detail__title">
            {t("apps-requests")} <span class="hx-app-detail__count">({knocks().length})</span>
          </h3>
          <For each={knocks()} fallback={<p class="hx-app-detail__empty">{t("apps-requests-none")}</p>}>{knock => (
            <AppKnockCard app={props.app.name} knock={knock}
              onDecision={props.actions?.onKnockDecision && (decision => props.actions?.onKnockDecision?.(props.app.id, knock.id, decision))} />
          )}</For>
        </section>

        <section class="hx-app-detail__section" aria-labelledby={`${id}-members`}>
          <h3 id={`${id}-members`} class="hx-app-detail__title">
            {t("apps-members")} <span class="hx-app-detail__count">({props.app.members?.length ?? 0})</span>
          </h3>
          <SearchField label={t("apps-members-search")} value={query()} onValueChange={setQuery} />
          <ul class="hx-app-detail__list" aria-labelledby={`${id}-members`}>
            <For each={members()} fallback={<li class="hx-app-detail__empty">{t("apps-members-no-match")}</li>}>{member => {
              const self = () => member.person.id === props.selfId;
              const menu = (): MenuAction[] => self() ? [] : [
                ...props.actions?.onMemberRole ? [{
                  id: "role",
                  label: t(member.role === "admin" ? "apps-make-member" : "apps-make-admin"),
                  onSelect: () => props.actions?.onMemberRole?.(props.app.id, member.person.id, member.role === "admin" ? "member" : "admin"),
                }] : [],
                ...props.actions?.onRemoveMember ? [{
                  id: "remove", label: t("apps-remove-member", { name: member.person.name }), danger: true, icon: "close" as const,
                  onSelect: () => setRemoveTarget(member.person.id),
                }] : [],
              ];
              const remove = () => menu().find(action => action.id === "remove");
              return <li class="hx-app-detail__member" data-member={member.person.id}>
                <Row class="hx-people-row" title={<PersonProfileRef person={member.person}
                  avatarClass="hx-people-row__avatar" label={<strong class="hx-people-row__name">{member.person.name}</strong>} />}
                  subtitle={t(`groups-role-${member.role}`)}
                  label={profiles?.friend(member.person.id) ? t("friends-open-details-for", { name: member.person.name })
                    : t("apps-member-actions", { name: member.person.name })}
                  disabled={!profiles?.friend(member.person.id) && !menu().length}
                  actions={{
                    primary: () => profiles?.friend(member.person.id) ? profiles.open(member.person.id) : openMemberMenu(member.person.id),
                    menu: menu().length ? menu() : undefined,
                    swipe: remove(),
                  }} />
                <Show when={removeTarget() === member.person.id}>
                  <ConfirmRemoval name={member.person.name} detail={t("apps-remove-member-detail")}
                    onCancel={() => setRemoveTarget(undefined)}
                    onConfirm={() => {
                      setRemoveTarget(undefined);
                      props.actions?.onRemoveMember?.(props.app.id, member.person.id);
                    }} />
                </Show>
              </li>;
            }}</For>
          </ul>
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
  );
}
