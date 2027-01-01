import { createEffect, createSignal, createUniqueId, For, onMount, Show } from "solid-js";
import { BackButton } from "../primitives/back-button/index.jsx";
import { Icon } from "../primitives/icon/index.jsx";
import { Tooltip } from "../primitives/tooltip/index.jsx";
import type { AddFriendViewModel } from "../../../panel/view-models/add-friend.js";
import { REQUEST_INTRO_MAX_CHARS, validRequestIntro } from "../../../social/request/wire.js";
import { PersonRow } from "../people/person-row.jsx";
import { StatusBadge } from "../people/status-badge.jsx";
import { useDateFormatter, useT } from "../i18n/context.jsx";
import { PeerIdScanner } from "./peer-id-scanner.jsx";

export interface AddFriendSheetClasses {
  root?: string;
  header?: string;
  content?: string;
  profile?: string;
  status?: string;
  actions?: string;
}

export interface AddFriendSheetProps {
  model: Omit<AddFriendViewModel, "person"> & { person?: AddFriendViewModel["person"] };
  /** the surrounding panel provides the QR scanner action. */
  hideScanner?: boolean;
  classes?: AddFriendSheetClasses;
  ariaLabel?: string;
  onIntroductionChange?(value: string): void;
  onPeerIdChange?(value: string): void;
  onSend?(): void;
  onCancel?(): void;
  onNextAction?(id: string): void;
}

export function AddFriendSheet(props: AddFriendSheetProps) {
  const t = useT();
  const date = useDateFormatter();
  const [cameraSupported, setCameraSupported] = createSignal(false);
  const [scanning, setScanning] = createSignal(false);
  let scanButton: HTMLButtonElement | undefined;
  onMount(() => setCameraSupported(typeof navigator.mediaDevices?.getUserMedia === "function"));
  const closeScanner = () => {
    setScanning(false);
    scanButton?.focus();
  };
  // a request that is sending or sent cannot be edited.
  const pending = () => props.model.state === "pending" || props.model.state === "sending";
  // the host filled in an id it does not let change (a shared profile, a member list).
  const known = () => !props.onPeerIdChange && !!props.model.peerId;
  const locked = () => pending() || known();
  const canScan = () => cameraSupported() && !props.hideScanner && !!props.onPeerIdChange && !locked();
  const idField = createUniqueId();
  const introInvalid = () => !pending() && !validRequestIntro(props.model.introduction);
  const canSend = () => !pending() && props.onSend && props.model.peerId.trim() && props.model.introduction.trim() && !introInvalid();
  createEffect(() => {
    if (pending()) setScanning(false);
  });
  const showsFeedback = () => {
    const state = props.model.state;
    return state === "accepted" || state === "declined" || state === "expired" || state === "queued offline";
  };

  return (
    <section class={`hx-sheet ${props.classes?.root ?? ""}`} aria-label={props.ariaLabel ?? t("friends-add-title")}>
      <header class={`hx-sheet__header ${props.classes?.header ?? ""}`}>
        <Show when={props.onCancel}><BackButton onClick={() => props.onCancel?.()} /></Show>
        <h1>{t("friends-add-title")}</h1>
      </header>
      <Show when={!showsFeedback()} fallback={
        <div class={`hx-sheet__content hx-sheet__feedback ${props.classes?.content ?? ""}`}>
          <Show when={props.model.person}>{person => <PersonRow person={person()} class={props.classes?.profile} />}</Show>
          <div class={`hx-sheet__status ${props.classes?.status ?? ""}`} role="status">
            <StatusBadge text={props.model.status} />
            <Show when={props.model.feedback?.time}>
              {time => <time dateTime={time().dateTime}>{date(time().dateTime) || time().label}</time>}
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
        <form class={`hx-sheet__content ${props.classes?.content ?? ""}`} onSubmit={event => {
          event.preventDefault();
          if (canSend()) props.onSend?.();
        }}>
          <Show when={props.model.person}>{person => <PersonRow person={person()} class={`hx-sheet__person ${props.classes?.profile ?? ""}`} />}</Show>
          <div class="hx-label">
            <label for={idField}>{t("friends-add-their-id")}</label>
            <div class="hx-field-row">
              <input id={idField} data-tour="friend-id" value={props.model.peerId} onInput={event => !locked() && props.onPeerIdChange?.(event.currentTarget.value)} placeholder={t("friends-add-id")} readOnly={locked()} disabled={!locked() && !props.onPeerIdChange} />
              <Show when={canScan() && !scanning()}>
                <Tooltip ref={element => { scanButton = element; }} description={t("friends-add-scan")} variant="ghost" data-icon-only
                  aria-label={t("friends-add-scan")} title={t("friends-add-scan")} onClick={() => setScanning(true)}><Icon name="qr" /></Tooltip>
              </Show>
            </div>
          </div>
          <Show when={canScan() && scanning()}>
            <PeerIdScanner onClose={closeScanner} onScan={value => {
              props.onPeerIdChange?.(value);
              closeScanner();
            }} />
          </Show>
          <label class="hx-label">
            {t("friends-add-introduction")}
            <textarea data-tour="friend-introduction" value={props.model.introduction} onInput={event => !pending() && props.onIntroductionChange?.(event.currentTarget.value)} placeholder={props.model.person?.name ? t("friends-add-introduction-placeholder-named", { name: props.model.person.name }) : t("friends-add-introduction-placeholder")} readOnly={pending()} disabled={!pending() && !props.onIntroductionChange}
              aria-invalid={introInvalid() || undefined} aria-describedby={introInvalid() ? `${idField}-intro-error` : undefined} />
          </label>
          <Show when={introInvalid()}>
            <p role="alert" id={`${idField}-intro-error`}>{t("request-intro-too-long", { count: REQUEST_INTRO_MAX_CHARS })}</p>
          </Show>
          <Show when={props.model.status || props.model.detail}>
            <div class={`hx-sheet__status ${props.classes?.status ?? ""}`} role="status">
              <Show when={props.model.status}><StatusBadge text={props.model.status} /></Show>
              <Show when={props.model.detail}><p>{props.model.detail}</p></Show>
            </div>
          </Show>
          <div class={`hx-sheet__send ${props.classes?.actions ?? ""}`}>
            <button type="submit" data-tour="send-friend-request" class="hx-button hx-button--primary" disabled={!canSend()}>{t("friends-add-send")}</button>
          </div>
        </form>
      </Show>
    </section>
  );
}
