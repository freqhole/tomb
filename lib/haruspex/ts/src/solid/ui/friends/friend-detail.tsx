import { createEffect, createSignal, createUniqueId, For, Match, Show, splitProps, Switch } from "solid-js";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import type { FriendDetailView, SharedGroupView } from "../../../panel/view-models/friend-detail.js";
import type { FriendPresence } from "../../../panel/view-models/friend-list.js";
import type { RequestDelivery } from "../../../panel/view-models/friend-requests.js";
import { joinClasses } from "../join-classes.js";
import { useT } from "../i18n/context.jsx";
import { HxPresentationCard } from "../presentation/index.js";
import { HxPersonAbout } from "../presentation/presentation-card.jsx";
import { Combobox } from "../patterns/combobox/index.jsx";
import { BackButton, Button, Checkbox, Icon } from "../primitives/index.js";
import { AppRows, type AppRowView } from "../apps/app-row.jsx";
import { LimitNotice } from "../shared/limit-notice.jsx";
import { PeerKeyDisplay } from "../shared/peer-key-display.jsx";

export type FriendDetailRemoveStep = "idle" | "confirming" | "removing";

/** an app the friend hosts or has connected; shared marks an app you both use. */
export type FriendAppView = AppRowView;

export interface FriendDetailClasses {
  root?: string;
  back?: string;
  header?: string;
  avatar?: string;
  presence?: string;
  name?: string;
  alias?: string;
  row?: string;
  label?: string;
  input?: string;
  button?: string;
  chip?: string;
  added?: string;
  remove?: string;
  confirm?: string;
}

export interface FriendDetailProps {
  person: PersonView;
  presence: FriendPresence;
  alias?: string;
  aliasEditing?: boolean;
  aliasDraft?: string;
  initialFocus?: "profile" | "alias" | "tags" | "remove";
  fullId: string;
  tags: readonly string[];
  tagsFull?: boolean;
  tagLimits?: FriendDetailView["limits"];
  sharedGroups?: readonly SharedGroupView[];
  /** apps the friend hosts or shares with you. */
  apps?: readonly FriendAppView[];
  /** opens an app's detail from its row; rows are inert without it. */
  onOpenApp?: (app: FriendAppView) => void;
  /** the app last opened, marked when returning to the profile. */
  selectedApp?: string;
  /** existing tags this friend does not have yet; the host also enforces the tag limits. */
  availableTags: readonly string[];
  addedLabel: string;
  addedAt: string;
  removeStep: FriendDetailRemoveStep;
  onBack: () => void;
  /** opens the friend's conversation when chat is available. */
  onChat?: () => void;
  onAliasEdit: () => void;
  onAliasDraftChange: (value: string) => void;
  onAliasSave: () => void;
  onAliasCancel: () => void;
  onAddTag: (tag: string) => void;
  onRemoveTag: (tag: string) => void;
  /** called with the trimmed, non-empty name typed into the "+ new" field. */
  onCreateTag: (tag: string) => void;
  onRemove: () => void;
  onBlock?: () => void;
  /**
   * `deleteChat` is the "also delete our conversation" choice (checked by default) and `block` the
   * "also block" one; a pending request has neither and always gets both false.
   */
  onRemoveConfirm: (choice: { deleteChat: boolean; block: boolean }) => void;
  onRemoveCancel: () => void;
  /** a sent request not answered yet: shows how far it got, and a resend button while it is queued, in place of the friend controls. */
  pending?: { delivery: RequestDelivery; onResend?: () => void; resending?: boolean };
  class?: string;
  classes?: FriendDetailClasses;
}

export function FriendDetail(props: FriendDetailProps) {
  const id = createUniqueId();
  const [tagDraft, setTagDraft] = createSignal<string>();
  const [alsoBlock, setAlsoBlock] = createSignal(false);
  const [deleteChat, setDeleteChat] = createSignal(true);
  createEffect(() => {
    if (props.removeStep !== "idle") return;
    setAlsoBlock(false);
    setDeleteChat(true);
  });
  const tagLimitReached = (name: keyof NonNullable<FriendDetailProps["tagLimits"]>) => {
    const limit = props.tagLimits?.[name];
    return limit !== undefined && limit.current >= limit.max;
  };
  const cannotAddTag = () => props.tagsFull || tagLimitReached("tagsPerFriend") || tagLimitReached("tags") && !props.availableTags.length;
  let addTagButton: HTMLButtonElement | undefined;
  const closeTagPicker = (refocus = true) => {
    setTagDraft(undefined);
    if (refocus) queueMicrotask(() => addTagButton?.focus());
  };
  const t = useT();
  const rowClass = () => joinClasses("hx-friend-detail__row", props.classes?.row);
  const labelClass = () => joinClasses("hx-friend-detail__label", props.classes?.label);
  const buttonClass = (...extra: Array<string | undefined>) => joinClasses("hx-friend-detail__button", props.classes?.button, ...extra);
  const chipClass = () => joinClasses("hx-friend-detail__chip", props.classes?.chip);
  const focusEntry = (entry: FriendDetailProps["initialFocus"], element: HTMLElement) => {
    if (props.initialFocus === entry) queueMicrotask(() => element.focus());
  };

  return (
    <section class={joinClasses("hx-friend-detail", props.classes?.root, props.class)} data-back-layout aria-labelledby={`${id}-name`}>
      <BackButton class={joinClasses("hx-friend-detail__back", props.classes?.back)}
        ref={button => focusEntry("profile", button)} label={t("friends-detail-back")} onClick={() => props.onBack()} />

      <HxPresentationCard
        card={props.person}
        heading
        nameId={`${id}-name`}
        class={joinClasses("hx-friend-detail__header", props.classes?.header)}
        classes={splitProps(props.classes ?? {}, ["root"])[1]}
        presence={props.presence}
        summary={false}
        nameSuffix={
          <Show when={props.alias}>
            <em class={joinClasses("hx-friend-detail__alias", props.classes?.alias)}>({props.alias})</em>
          </Show>
        }
      />
      <HxPersonAbout person={props.person} />
      <Show when={props.onChat}><div><Button variant="primary" onClick={() => props.onChat?.()}>{t("friends-menu-start-conversation")}</Button></div></Show>
      <Show when={props.pending}>{pending => <div class="hx-friend-detail__pending">
        <p role="status"><strong>{t(`friends-pending-${pending().delivery}`)}</strong></p>
        <p class="hx-friend-detail__muted">
          {t(pending().delivery === "queued" ? "friends-pending-queued-detail" : "friends-pending-detail")}
        </p>
        <Show when={pending().delivery === "queued" && pending().onResend}>
          <div><Button variant="primary" disabled={pending().resending} onClick={() => pending().onResend?.()}>
            {t(pending().resending ? "friends-pending-resending" : "friends-pending-resend")}
          </Button></div>
        </Show>
      </div>}</Show>

      <dl class="hx-friend-detail__rows">
        <Show when={!props.pending}>
        <div class={joinClasses(rowClass(), props.aliasEditing ? undefined : "hx-friend-detail__row--inline")}>
          <Show when={props.aliasEditing || props.alias}>
            <dt class={labelClass()}>
              <Show when={props.aliasEditing} fallback={t("friends-detail-alias")}>
                <label for={`${id}-alias`}>{t("friends-detail-alias")}</label>
              </Show>
            </dt>
          </Show>
          <dd class="hx-friend-detail__value">
            <Show
              when={props.aliasEditing}
              fallback={
                <Show when={props.alias} fallback={
                  <button type="button" class={buttonClass("hx-friend-detail__chip--add")} aria-label={t("friends-detail-add-alias")}
                    onClick={() => props.onAliasEdit()}><Icon name="plus" />{t("friends-detail-alias")}</button>
                }>
                  <span>{props.alias}</span>
                  <button type="button" class={buttonClass()} onClick={() => props.onAliasEdit()}>{t("friends-detail-edit-alias")}</button>
                </Show>
              }
            >
              <form
                class="hx-friend-detail__alias-form"
                onSubmit={event => {
                  event.preventDefault();
                  props.onAliasSave();
                }}
              >
                <input
                  id={`${id}-alias`}
                  class={joinClasses("hx-friend-detail__input", props.classes?.input)}
                  value={props.aliasDraft ?? ""}
                  ref={input => focusEntry("alias", input)}
                  onInput={event => props.onAliasDraftChange(event.currentTarget.value)}
                />
                <button type="button" class={buttonClass()} onClick={() => props.onAliasCancel()}>{t("friends-detail-cancel")}</button>
                <button type="submit" class={buttonClass("hx-friend-detail__button--primary")}>{t("friends-detail-save")}</button>
              </form>
            </Show>
          </dd>
        </div>
        </Show>

        <div class={rowClass()}>
          <dd class="hx-friend-detail__value">
            <PeerKeyDisplay value={props.fullId} />
          </dd>
        </div>

        <Show when={!props.pending}>
        <div class={joinClasses(rowClass(), props.tags.length || tagDraft() !== undefined ? undefined : "hx-friend-detail__row--inline")}>
          <Show when={props.tags.length || tagDraft() !== undefined}><dt class={labelClass()}>{t("friends-detail-tags")}</dt></Show>
          <dd class="hx-friend-detail__value hx-friend-detail__chips" tabIndex={props.initialFocus === "tags" ? -1 : undefined}
            ref={tags => focusEntry("tags", tags)}>
            <For each={props.tags}>{tag => (
              <span class={chipClass()}>
                {tag}
                <button type="button" class="hx-friend-detail__chip-remove" aria-label={t("friends-remove-tag-label", { tag })} onClick={() => props.onRemoveTag(tag)}>
                  <span aria-hidden="true">×</span>
                </button>
              </span>
            )}</For>
            <Show
              when={tagDraft() !== undefined && !cannotAddTag()}
              fallback={
                <button type="button" class={buttonClass("hx-friend-detail__chip--add")} aria-label={t("friends-detail-add-tag")} disabled={cannotAddTag()}
                  ref={element => { addTagButton = element; }} onClick={() => setTagDraft("")}><Icon name="plus" />{t("friends-detail-tag")}</button>
              }
            >
              <div class="hx-friend-detail__tag-picker">
                <Combobox label={t("friends-detail-add-tag")} options={props.availableTags} autofocus maxLength={32}
                  createLabel={tag => t("friends-detail-create-tag", { tag })}
                  onSelect={tag => { closeTagPicker(); props.onAddTag(tag); }}
                  onCreate={tagLimitReached("tags") ? undefined : tag => { closeTagPicker(); props.onCreateTag(tag); }}
                  onCancel={reason => closeTagPicker(reason === "escape")} />
              </div>
            </Show>
          </dd>
          <Show when={(tagLimitReached("tagsPerFriend") || tagLimitReached("tags")) && props.tagLimits}>{limits => <dd class="hx-friend-detail__value">
            <LimitNotice limit="tagsPerFriend" {...limits().tagsPerFriend} />
            <LimitNotice limit="tags" {...limits().tags} />
          </dd>}</Show>
        </div>
        </Show>
        <Show when={props.sharedGroups?.length}>
          <div class={rowClass()}>
            <dt class={labelClass()}>{t("friends-detail-shared-groups")}</dt>
            <dd class="hx-friend-detail__value hx-friend-detail__chips">
              <For each={props.sharedGroups}>{group => <span class={chipClass()}>{group.name}</span>}</For>
            </dd>
          </div>
        </Show>
        <Show when={props.apps}>{apps => (
          <div class={rowClass()}>
            <dt class={labelClass()}>{t("friends-detail-apps")}</dt>
            <dd class="hx-friend-detail__apps">
              <Show when={apps().length} fallback={<span class="hx-friend-detail__muted">{t("friends-detail-no-apps")}</span>}>
                <AppRows apps={apps()} label={t("friends-detail-apps")} onOpen={props.onOpenApp} selected={props.selectedApp} />
              </Show>
            </dd>
          </div>
        )}</Show>
      </dl>

      <Show when={!props.pending}>
      <p class={joinClasses("hx-friend-detail__added", props.classes?.added)}><time dateTime={props.addedAt}>{props.addedLabel}</time></p>
      </Show>

      <div class={joinClasses("hx-friend-detail__remove", props.classes?.remove)}>
        <Switch>
          <Match when={props.removeStep === "idle"}>
            <button type="button" class={buttonClass("hx-friend-detail__button--danger-outline")} onClick={() => props.onRemove()}>
              {t(props.pending ? "friends-pending-remove" : "friends-detail-remove")}
            </button>
            <Show when={props.onBlock}><button type="button" class={buttonClass("hx-friend-detail__button--danger-outline")}
              onClick={() => props.onBlock?.()}>{t("chat-friend-block")}</button></Show>
          </Match>
          <Match when={props.removeStep !== "idle"}>
            <div role="group" aria-label={t(props.pending ? "friends-pending-remove-confirm-title" : "friends-detail-remove-confirm-title")}
              class={joinClasses("hx-friend-detail__confirm", props.classes?.confirm)}>
              <p>{t(props.pending ? "friends-pending-remove-confirm-detail" : "friends-detail-remove-confirm-detail")}</p>
              <Show when={!props.pending}>
                <Checkbox label={t("friends-detail-also-delete-chat")} checked={deleteChat()} onChange={setDeleteChat}
                  disabled={props.removeStep === "removing"} />
              </Show>
              <Show when={props.onBlock && !props.pending}>
                <Checkbox label={t("friends-detail-also-block")} checked={alsoBlock()} onChange={setAlsoBlock}
                  disabled={props.removeStep === "removing"} />
              </Show>
              <div class="hx-actions">
                <button type="button" class={buttonClass()} disabled={props.removeStep === "removing"} onClick={() => props.onRemoveCancel()}>{t("friends-detail-cancel")}</button>
                <button type="button" class={buttonClass("hx-friend-detail__button--danger")} disabled={props.removeStep === "removing"}
                  ref={button => focusEntry("remove", button)} onClick={() => props.onRemoveConfirm(props.pending
                    ? { deleteChat: false, block: false }
                    : { deleteChat: deleteChat(), block: alsoBlock() && props.onBlock !== undefined })}>
                  {t(props.removeStep === "removing"
                    ? props.pending ? "friends-pending-removing" : "friends-detail-removing"
                    : props.pending ? "friends-pending-remove-confirm" : "friends-detail-remove-confirm")}
                </button>
              </div>
            </div>
          </Match>
        </Switch>
      </div>
    </section>
  );
}
