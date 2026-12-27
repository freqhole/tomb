import { createUniqueId, For, Show } from "solid-js";
import { joinClasses } from "../join-classes.js";
import { useT } from "../i18n/context.jsx";

export interface DestroyConfirmSheetClasses {
  root?: string;
  heading?: string;
  consequences?: string;
  instruction?: string;
  input?: string;
  actions?: string;
  confirm?: string;
  cancel?: string;
}

export interface DestroyConfirmSheetProps {
  typed: string;
  confirmationWord: string;
  consequences: readonly string[];
  destroying?: boolean;
  eraseDevice?: boolean;
  onTypedChange: (value: string) => void;
  onConfirmDestroy: () => void;
  onCancel: () => void;
  class?: string;
  classes?: DestroyConfirmSheetClasses;
}

export function DestroyConfirmSheet(props: DestroyConfirmSheetProps) {
  const t = useT();
  const id = createUniqueId();
  const ready = () => props.typed === props.confirmationWord && !props.destroying;
  return (
    <div
      role="alertdialog"
      aria-modal="false"
      aria-labelledby={`${id}-heading`}
      aria-describedby={`${id}-instruction`}
      class={joinClasses("hx-destroy-sheet", props.classes?.root, props.class)}
    >
      <h4 id={`${id}-heading`} class={joinClasses("hx-destroy-sheet__heading", props.classes?.heading)}>
        {t(props.eraseDevice ? "settings-danger-erase-title" : "settings-danger-confirm-title")}
      </h4>
      <ul class={joinClasses("hx-destroy-sheet__consequences", props.classes?.consequences)}>
        <For each={props.consequences}>{consequence => <li>{consequence}</li>}</For>
      </ul>
      <label for={`${id}-confirmation`} id={`${id}-instruction`} class={joinClasses("hx-destroy-sheet__instruction", props.classes?.instruction)}>
        {t("settings-danger-confirm-instruction")} <strong>{props.confirmationWord}</strong>
      </label>
      <input
        id={`${id}-confirmation`}
        class={joinClasses("hx-destroy-sheet__input", props.classes?.input)}
        value={props.typed}
        autocomplete="off"
        spellcheck={false}
        disabled={props.destroying}
        onInput={event => props.onTypedChange(event.currentTarget.value)}
      />
      <div class={joinClasses("hx-actions", props.classes?.actions)}>
        <button
          type="button"
          class={joinClasses("hx-button", "hx-button--secondary", props.classes?.cancel)}
          disabled={props.destroying}
          onClick={() => props.onCancel()}
        >
          {t("settings-danger-cancel")}
        </button>
        <button
          type="button"
          class={joinClasses("hx-button", "hx-button--danger", props.classes?.confirm)}
          disabled={!ready()}
          onClick={() => {
            if (ready()) props.onConfirmDestroy();
          }}
        >
          {t(props.eraseDevice ? (props.destroying ? "settings-danger-erasing" : "settings-danger-erase-confirm")
            : (props.destroying ? "settings-danger-destroying" : "settings-danger-confirm-action"))}
        </button>
      </div>
    </div>
  );
}

export interface DangerZoneClasses {
  root?: string;
  heading?: string;
  detail?: string;
  action?: string;
  sheet?: DestroyConfirmSheetClasses;
}

export interface DangerZoneProps {
  confirmOpen: boolean;
  typed: string;
  confirmationWord: string;
  consequences: readonly string[];
  destroying?: boolean;
  eraseDevice?: boolean;
  erased?: boolean;
  onRequestErase?: () => void;
  onWipeLocal?: () => void;
  onRequestDestroy: () => void;
  onTypedChange: (value: string) => void;
  onConfirmDestroy: () => void;
  onCancel: () => void;
  class?: string;
  classes?: DangerZoneClasses;
}

export function DangerZone(props: DangerZoneProps) {
  const t = useT();
  const id = createUniqueId();
  const action = (label: ReturnType<typeof t>, onClick: () => void) => (
    <button type="button" disabled={props.destroying}
      class={joinClasses("hx-button", "hx-button--danger", "hx-danger-zone__action", props.classes?.action)}
      onClick={onClick}>{label}</button>
  );
  return (
    <section class={joinClasses("hx-danger-zone", props.classes?.root, props.class)} aria-labelledby={`${id}-heading`}>
      <h3 id={`${id}-heading`} class={joinClasses("hx-danger-zone__heading", props.classes?.heading)}>{t("settings-danger-title")}</h3>
      <Show when={!props.erased} fallback={<p role="status">{t("settings-danger-erased")}</p>}>
      <p class={joinClasses("hx-danger-zone__detail", props.classes?.detail)}>
        {t(props.onWipeLocal ? "settings-danger-local-detail" : "settings-danger-detail")}
      </p>
      <Show when={!props.onWipeLocal} fallback={action(t(props.destroying ? "settings-danger-erasing" : "settings-danger-erase-confirm"), () => props.onWipeLocal?.())}>
      <Show
        when={props.confirmOpen}
        fallback={<>
          <Show when={props.onRequestErase}>{erase => action(t("settings-danger-erase-action"), erase())}</Show>
          {action(t("settings-danger-action"), () => props.onRequestDestroy())}
        </>}
      >
        <DestroyConfirmSheet
          typed={props.typed}
          confirmationWord={props.confirmationWord}
          consequences={props.consequences}
          destroying={props.destroying}
          eraseDevice={props.eraseDevice}
          onTypedChange={props.onTypedChange}
          onConfirmDestroy={props.onConfirmDestroy}
          onCancel={props.onCancel}
          classes={props.classes?.sheet}
        />
      </Show>
      </Show>
      </Show>
    </section>
  );
}
