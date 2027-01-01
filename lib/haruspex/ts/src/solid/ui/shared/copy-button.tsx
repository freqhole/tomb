import { createSignal, onCleanup } from "solid-js";
import { logger } from "../../../log.js";
import { useT } from "../i18n/context.jsx";
import { joinClasses } from "../join-classes.js";

const COPIED_FOR_MS = 5000;

const log = logger("solid.shared.copy");

/**
 * a copy button that reads "copied!" in place for five seconds, then resets. both labels share one
 * grid cell, so the button keeps its width either way. the name stays the action ("copy link"); a
 * hidden status announces the copy, and a failure is shown as text after the button.
 */
export function CopyButton(props: {
  value: string;
  label: string;
  /** the button's name when the visible label is too short to say what is copied. */
  ariaLabel?: string;
  failed: string;
  /** called once the value is on the clipboard. */
  onCopied?: (value: string) => void;
  class?: string;
}) {
  const t = useT();
  const [state, setState] = createSignal<"copied" | "failed">();
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));
  const copy = async () => {
    clearTimeout(timer);
    try {
      await navigator.clipboard.writeText(props.value);
      setState("copied");
      props.onCopied?.(props.value);
    } catch {
      log.error("value", "copy failed");
      setState("failed");
    }
    timer = setTimeout(() => setState(undefined), COPIED_FOR_MS);
  };
  return <>
    <button type="button" class={joinClasses("hx-button hx-button--secondary hx-copy", props.class)}
      aria-label={props.ariaLabel ?? props.label} data-copied={state() === "copied" ? "" : undefined}
      onClick={() => { void copy(); }}>
      <span aria-hidden="true">{props.label}</span>
      <span aria-hidden="true">{t("copy-copied")}</span>
    </button>
    <span role="status" class="hx-copy__status" data-failed={state() === "failed" ? "" : undefined}>
      {state() === "copied" ? t("copy-copied") : state() === "failed" ? props.failed : ""}
    </span>
  </>;
}
