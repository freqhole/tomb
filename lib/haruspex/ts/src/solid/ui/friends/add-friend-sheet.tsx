import { For, Show } from "solid-js";
import type { AddFriendTab, AddFriendViewModel } from "../../../panel/view-models/add-friend.js";
import { PersonRow } from "../people/person-row.jsx";
import { ProfileCard } from "../people/profile-card.jsx";
import { StatusBadge } from "../people/status-badge.jsx";
import { useT } from "../i18n/context.jsx";

export interface AddFriendSheetClasses {
  root?: string;
  header?: string;
  tabs?: string;
  content?: string;
  profile?: string;
  status?: string;
  actions?: string;
}

export interface AddFriendSheetProps {
  model: Omit<AddFriendViewModel, "person"> & { person?: AddFriendViewModel["person"] };
  /** only show the supported id entry method, without the static preview notice. */
  idOnly?: boolean;
  classes?: AddFriendSheetClasses;
  ariaLabel?: string;
  navigationAriaLabel?: string;
  onTabChange?(tab: AddFriendTab): void;
  onIntroductionChange?(value: string): void;
  onPeerIdChange?(value: string): void;
  onSend?(): void;
  onCancel?(): void;
  onNextAction?(id: string): void;
}

export function AddFriendSheet(props: AddFriendSheetProps) {
  const t = useT();
  const pending = () => props.model.state === "pending";
  const showsFeedback = () => {
    const state = props.model.state;
    return state === "accepted" || state === "declined" || state === "expired" || state === "queued offline";
  };

  return (
    <section class={`hx-sheet ${props.classes?.root ?? ""}`} aria-label={props.ariaLabel ?? t("friends-add-title")}>
      <header class={`hx-sheet__header ${props.classes?.header ?? ""}`}>
        <div>
          <p class="hx-eyebrow">{t("friends-add-eyebrow")}</p>
          <h1>{t("friends-add-title")}</h1>
          <Show when={!showsFeedback()}>
            <p>{t("friends-add-detail")}</p>
          </Show>
        </div>
      </header>
      <Show when={!showsFeedback()} fallback={
        <div class={`hx-sheet__content hx-sheet__feedback ${props.classes?.content ?? ""}`}>
          <Show when={props.model.person}>{person => <PersonRow person={person()} class={props.classes?.profile} />}</Show>
          <div class={`hx-sheet__status ${props.classes?.status ?? ""}`} role="status">
            <StatusBadge text={props.model.status} />
            <Show when={props.model.feedback?.time}>
              {time => <time dateTime={time().dateTime}>{time().label}</time>}
            </Show>
            <p>{props.model.detail}</p>
          </div>
          <Show when={props.model.feedback?.nextActions.length}>
            <div class={`hx-sheet__actions ${props.classes?.actions ?? ""}`}>
              <For each={props.model.feedback?.nextActions}>
                {action => (
                  <button type="button" class="hx-button hx-button--secondary" disabled={!props.onNextAction} onClick={() => props.onNextAction?.(action.id)}>
                    {action.label}
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>
      }>
        <Show when={!props.idOnly}><nav class={`hx-tabs ${props.classes?.tabs ?? ""}`} aria-label={props.navigationAriaLabel ?? t("friends-add-methods")}>
          <For each={["link", "nearby", "id"] as const}>{tab => (
            <button type="button" aria-pressed={props.model.tab === tab} onClick={() => props.onTabChange?.(tab)} disabled={pending() || !props.onTabChange}>{t(`friends-add-${tab}`)}</button>
          )}</For>
        </nav></Show>
        <form class={`hx-sheet__content ${props.classes?.content ?? ""}`} onSubmit={event => {
          event.preventDefault();
          if (!pending() && props.onSend && props.model.peerId.trim()) props.onSend();
        }}>
          <Show when={props.model.tab === "link"}>
            <p class="hx-hint">{t("friends-add-link-hint")}</p>
            <button type="button" class="hx-button hx-button--secondary" disabled>{t("friends-add-scan")}</button>
          </Show>
          <Show when={props.model.tab === "nearby"}>
            <p class="hx-hint">{t("friends-add-nearby-hint")}</p>
          </Show>
          <Show when={props.model.tab === "id"}>
            <label class="hx-label">
              {t("friends-add-their-id")}
              <input value={props.model.peerId} onInput={event => !pending() && props.onPeerIdChange?.(event.currentTarget.value)} placeholder={t("friends-add-id")} readOnly={pending()} disabled={!pending() && !props.onPeerIdChange} />
            </label>
          </Show>
          <Show when={props.model.person}>{person => <ProfileCard person={person()} class={props.classes?.profile} />}</Show>
          <label class="hx-label">
            {t("friends-add-introduction")} <span>{t("friends-add-optional")}</span>
            <textarea value={props.model.introduction} onInput={event => !pending() && props.onIntroductionChange?.(event.currentTarget.value)} placeholder={t("friends-add-introduction-placeholder")} readOnly={pending()} disabled={!pending() && !props.onIntroductionChange} />
          </label>
          <div class={`hx-sheet__status ${props.classes?.status ?? ""}`} role="status">
            <StatusBadge text={props.model.status} />
            <p>{props.model.detail}</p>
          </div>
          <div class={`hx-sheet__actions ${props.classes?.actions ?? ""}`}>
            <button type="button" class="hx-button hx-button--secondary" disabled={!props.onCancel} onClick={() => props.onCancel?.()}>{t("friends-detail-cancel")}</button>
            <button type="submit" class="hx-button hx-button--primary" disabled={pending() || !props.onSend || !props.model.peerId.trim()}>{t("friends-add-send")}</button>
          </div>
          <Show when={!props.idOnly}><p class="hx-capability">{t("friends-add-preview")}</p></Show>
        </form>
      </Show>
    </section>
  );
}
