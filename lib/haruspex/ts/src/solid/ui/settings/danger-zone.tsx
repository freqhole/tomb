import { createUniqueId, For, Show } from "solid-js";
import { joinClasses } from "../join-classes.js";

export type DestroyConfirmSheetTranslate = (key:
  | "confirm-title" | "confirm-instruction" | "confirm-action" | "cancel" | "destroying",
) => string;

export type DangerZoneTranslate = (key:
  | "title" | "detail" | "action"
  | Parameters<DestroyConfirmSheetTranslate>[0],
) => string;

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
  translate: DestroyConfirmSheetTranslate;
  onTypedChange: (value: string) => void;
  onConfirmDestroy: () => void;
  onCancel: () => void;
  class?: string;
  classes?: DestroyConfirmSheetClasses;
}

export function DestroyConfirmSheet(props: DestroyConfirmSheetProps) {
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
      <h4 id={`${id}-heading`} class={joinClasses("hx-destroy-sheet__heading", props.classes?.heading)}>{props.translate("confirm-title")}</h4>
      <ul class={joinClasses("hx-destroy-sheet__consequences", props.classes?.consequences)}>
        <For each={props.consequences}>{consequence => <li>{consequence}</li>}</For>
      </ul>
      <p id={`${id}-instruction`} class={joinClasses("hx-destroy-sheet__instruction", props.classes?.instruction)}>
        {props.translate("confirm-instruction")} <strong>{props.confirmationWord}</strong>
      </p>
      <input
        class={joinClasses("hx-destroy-sheet__input", props.classes?.input)}
        value={props.typed}
        autocomplete="off"
        spellcheck={false}
        aria-describedby={`${id}-instruction`}
        disabled={props.destroying}
        onInput={event => props.onTypedChange(event.currentTarget.value)}
      />
      <div class={joinClasses("hx-destroy-sheet__actions", props.classes?.actions)}>
        <button
          type="button"
          class={joinClasses("hx-button", "hx-button--danger", props.classes?.confirm)}
          disabled={!ready()}
          onClick={() => {
            if (ready()) props.onConfirmDestroy();
          }}
        >
          {props.translate(props.destroying ? "destroying" : "confirm-action")}
        </button>
        <button
          type="button"
          class={joinClasses("hx-button", "hx-button--secondary", props.classes?.cancel)}
          disabled={props.destroying}
          onClick={() => props.onCancel()}
        >
          {props.translate("cancel")}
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
  translate: DangerZoneTranslate;
  onRequestDestroy: () => void;
  onTypedChange: (value: string) => void;
  onConfirmDestroy: () => void;
  onCancel: () => void;
  class?: string;
  classes?: DangerZoneClasses;
}

export function DangerZone(props: DangerZoneProps) {
  const id = createUniqueId();
  return (
    <section class={joinClasses("hx-danger-zone", props.classes?.root, props.class)} aria-labelledby={`${id}-heading`}>
      <h3 id={`${id}-heading`} class={joinClasses("hx-danger-zone__heading", props.classes?.heading)}>{props.translate("title")}</h3>
      <p class={joinClasses("hx-danger-zone__detail", props.classes?.detail)}>{props.translate("detail")}</p>
      <Show
        when={props.confirmOpen}
        fallback={
          <button
            type="button"
            class={joinClasses("hx-button", "hx-button--danger", "hx-danger-zone__action", props.classes?.action)}
            onClick={() => props.onRequestDestroy()}
          >
            {props.translate("action")}
          </button>
        }
      >
        <DestroyConfirmSheet
          typed={props.typed}
          confirmationWord={props.confirmationWord}
          consequences={props.consequences}
          destroying={props.destroying}
          translate={props.translate}
          onTypedChange={props.onTypedChange}
          onConfirmDestroy={props.onConfirmDestroy}
          onCancel={props.onCancel}
          classes={props.classes?.sheet}
        />
      </Show>
    </section>
  );
}
