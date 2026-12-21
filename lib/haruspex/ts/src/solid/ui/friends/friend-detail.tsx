import { createSignal, createUniqueId, For, Match, Show, Switch } from "solid-js";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import type { FriendPresence } from "../../../panel/view-models/friend-list.js";
import { joinClasses } from "../join-classes.js";

export type FriendDetailTranslate = (key:
  | "back" | "alias" | "no-alias" | "edit-alias" | "save" | "cancel"
  | "peer-id" | "copy-id" | "copied" | "tags" | "no-tags" | "add-tag" | "new-tag" | "remove-tag"
  | "remove" | "remove-confirm-title" | "remove-confirm-detail" | "remove-confirm" | "removing",
) => string;

export type FriendDetailRemoveStep = "idle" | "confirming" | "removing";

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
  person: PersonView; // needs: peer.friendDirectory
  presence: FriendPresence; // needs: peer.presence
  alias?: string;
  aliasEditing?: boolean; // needs: peer.friendManagement
  aliasDraft?: string; // needs: peer.friendManagement
  shortId: string;
  fullId: string;
  copied?: boolean;
  tags: readonly string[]; // needs: peer.friendTags
  /** existing tags this friend does not have yet; the host also enforces the tag limits. */
  availableTags: readonly string[]; // needs: peer.friendTags
  addedLabel: string;
  addedAt: string;
  removeStep: FriendDetailRemoveStep; // needs: peer.friendManagement
  onBack: () => void;
  onAliasEdit: () => void; // needs: peer.friendManagement
  onAliasDraftChange: (value: string) => void; // needs: peer.friendManagement
  onAliasSave: () => void; // needs: peer.friendManagement
  onAliasCancel: () => void; // needs: peer.friendManagement
  onCopyId: (fullId: string) => void;
  onAddTag: (tag: string) => void; // needs: peer.friendTags
  onRemoveTag: (tag: string) => void; // needs: peer.friendTags
  /** called with the trimmed, non-empty name typed into the "+ new" field. */
  onCreateTag: (tag: string) => void; // needs: peer.friendTags
  onRemove: () => void; // needs: peer.friendManagement
  onRemoveConfirm: () => void; // needs: peer.friendManagement
  onRemoveCancel: () => void; // needs: peer.friendManagement
  translate: FriendDetailTranslate;
  class?: string;
  classes?: FriendDetailClasses;
}

export function FriendDetail(props: FriendDetailProps) {
  const id = createUniqueId();
  const [tagDraft, setTagDraft] = createSignal<string>();
  const t = (key: Parameters<FriendDetailTranslate>[0]) => props.translate(key);
  const rowClass = () => joinClasses("hx-friend-detail__row", props.classes?.row);
  const labelClass = () => joinClasses("hx-friend-detail__label", props.classes?.label);
  const buttonClass = (...extra: Array<string | undefined>) => joinClasses("hx-friend-detail__button", props.classes?.button, ...extra);
  const chipClass = () => joinClasses("hx-friend-detail__chip", props.classes?.chip);

  return (
    <section class={joinClasses("hx-friend-detail", props.classes?.root, props.class)} aria-labelledby={`${id}-name`}>
      <button type="button" class={joinClasses("hx-friend-detail__back", props.classes?.back)} onClick={() => props.onBack()}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="m15 6-6 6 6 6" />
        </svg>
        {t("back")}
      </button>

      <header class={joinClasses("hx-friend-detail__header", props.classes?.header)}>
        <span class="hx-friend-detail__avatar-wrap" aria-hidden="true">
          <span class={joinClasses("hx-avatar", `hx-avatar--${props.person.tone}`, "hx-friend-detail__avatar", props.classes?.avatar)}>{props.person.initials}</span>
          <span class={joinClasses("hx-friend-detail__presence", props.classes?.presence)} data-presence={props.presence} />
        </span>
        <h2 id={`${id}-name`} class={joinClasses("hx-friend-detail__name", props.classes?.name)}>
          {props.person.name}
          <Show when={props.alias}>
            {" "}<em class={joinClasses("hx-friend-detail__alias", props.classes?.alias)}>({props.alias})</em>
          </Show>
        </h2>
      </header>

      <dl class="hx-friend-detail__rows">
        <div class={rowClass()}>
          <dt class={labelClass()}>
            <Show when={props.aliasEditing} fallback={t("alias")}>
              <label for={`${id}-alias`}>{t("alias")}</label>
            </Show>
          </dt>
          <dd class="hx-friend-detail__value">
            <Show
              when={props.aliasEditing}
              fallback={
                <>
                  <Show when={props.alias} fallback={<span class="hx-friend-detail__muted">{t("no-alias")}</span>}>
                    <span>{props.alias}</span>
                  </Show>
                  <button type="button" class={buttonClass()} onClick={() => props.onAliasEdit()}>{t("edit-alias")}</button>
                </>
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
                  onInput={event => props.onAliasDraftChange(event.currentTarget.value)}
                />
                <button type="submit" class={buttonClass("hx-friend-detail__button--primary")}>{t("save")}</button>
                <button type="button" class={buttonClass()} onClick={() => props.onAliasCancel()}>{t("cancel")}</button>
              </form>
            </Show>
          </dd>
        </div>

        <div class={rowClass()}>
          <dt class={labelClass()}>{t("peer-id")}</dt>
          <dd class="hx-friend-detail__value">
            <code title={props.fullId}>{props.shortId}</code>
            <button type="button" class={buttonClass()} onClick={() => props.onCopyId(props.fullId)}>{t("copy-id")}</button>
            <span role="status" class="hx-friend-detail__copied">{props.copied ? t("copied") : ""}</span>
          </dd>
        </div>

        <div class={rowClass()}>
          <dt class={labelClass()}>{t("tags")}</dt>
          <dd class="hx-friend-detail__value hx-friend-detail__chips">
            <For each={props.tags} fallback={<span class="hx-friend-detail__muted">{t("no-tags")}</span>}>{tag => (
              <span class={chipClass()}>
                {tag}
                <button type="button" class="hx-friend-detail__chip-remove" aria-label={`${t("remove-tag")}: ${tag}`} onClick={() => props.onRemoveTag(tag)}>
                  <span aria-hidden="true">×</span>
                </button>
              </span>
            )}</For>
            <Show when={props.availableTags.length}>
              <select
                class={joinClasses(chipClass(), "hx-friend-detail__chip--add")}
                aria-label={t("add-tag")}
                onChange={event => {
                  const tag = event.currentTarget.value;
                  event.currentTarget.value = "";
                  if (tag) props.onAddTag(tag);
                }}
              >
                <option value="">{t("add-tag")}</option>
                <For each={props.availableTags}>{tag => <option value={tag}>{tag}</option>}</For>
              </select>
            </Show>
            <Show
              when={tagDraft() !== undefined}
              fallback={
                <button type="button" class={joinClasses(chipClass(), "hx-friend-detail__chip--new")} onClick={() => setTagDraft("")}>
                  <span aria-hidden="true">+ </span>{t("new-tag")}
                </button>
              }
            >
              <form
                class="hx-friend-detail__alias-form"
                onSubmit={event => {
                  event.preventDefault();
                  const tag = tagDraft()?.trim();
                  if (tag) props.onCreateTag(tag);
                  setTagDraft(undefined);
                }}
              >
                <input
                  class={joinClasses("hx-friend-detail__input", props.classes?.input)}
                  aria-label={t("new-tag")}
                  maxLength={32}
                  value={tagDraft() ?? ""}
                  onInput={event => setTagDraft(event.currentTarget.value)}
                  onKeyDown={event => { if (event.key === "Escape") setTagDraft(undefined); }}
                  ref={input => queueMicrotask(() => input.focus())}
                />
                <button type="submit" class={buttonClass("hx-friend-detail__button--primary")}>{t("save")}</button>
                <button type="button" class={buttonClass()} onClick={() => setTagDraft(undefined)}>{t("cancel")}</button>
              </form>
            </Show>
          </dd>
        </div>
      </dl>

      <p class={joinClasses("hx-friend-detail__added", props.classes?.added)}><time dateTime={props.addedAt}>{props.addedLabel}</time></p>

      <div class={joinClasses("hx-friend-detail__remove", props.classes?.remove)}>
        <Switch>
          <Match when={props.removeStep === "idle"}>
            <button type="button" class={buttonClass("hx-friend-detail__button--danger-outline")} onClick={() => props.onRemove()}>{t("remove")}</button>
          </Match>
          <Match when={props.removeStep !== "idle"}>
            <div role="group" aria-label={t("remove-confirm-title")} class={joinClasses("hx-friend-detail__confirm", props.classes?.confirm)}>
              <p>{t("remove-confirm-detail")}</p>
              <div class="hx-friend-detail__confirm-actions">
                <button type="button" class={buttonClass("hx-friend-detail__button--danger")} disabled={props.removeStep === "removing"} onClick={() => props.onRemoveConfirm()}>
                  {props.removeStep === "removing" ? t("removing") : t("remove-confirm")}
                </button>
                <button type="button" class={buttonClass()} disabled={props.removeStep === "removing"} onClick={() => props.onRemoveCancel()}>{t("cancel")}</button>
              </div>
            </div>
          </Match>
        </Switch>
      </div>
    </section>
  );
}
