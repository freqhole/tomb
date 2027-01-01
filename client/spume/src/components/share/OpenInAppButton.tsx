import { createSignal, onCleanup, Show, type Component } from "solid-js";
import { encodeShareToken } from "../../utils/permalink";
import { tryOpenApp } from "../../utils/tryOpenApp";
import type { Remote } from "../../app/services/storage/schemas/remote";
import { buildSharePayload } from "./buildSharePayload";
import type { ShareTarget } from "./types";

export interface OpenInAppButtonProps {
  target: ShareTarget;
  source: Remote;
  /** optional exact app url from the resolved permalink candidate. */
  appUrl?: string;
}

export const OpenInAppButton: Component<OpenInAppButtonProps> = (props) => {
  const [fallback, setFallback] = createSignal(false);
  let cancel: (() => void) | undefined;
  onCleanup(() => cancel?.());

  const handleClick = () => {
    let appUrl: string;
    try {
      appUrl = props.appUrl ?? (() => {
        const payload = buildSharePayload(props.target, props.source);
        return `freqhole://o/${encodeShareToken(payload)}`;
      })();
    } catch {
      // can't build a link — silently bail; the permalink section already
      // surfaces the same error.
      return;
    }
    cancel?.();
    setFallback(false);
    cancel = tryOpenApp(appUrl, { onFallback: () => setFallback(true) });
  };

  return (
    <>
      <button
        type="button"
        onClick={handleClick}
        class="px-3 py-2 text-sm rounded-md bg-[var(--color-bg-tertiary)] hover:bg-[var(--color-bg-hover)] text-[var(--color-text-primary)] border border-[var(--color-border-default)] transition-colors"
      >
        open in app
      </button>
      <Show when={fallback()}>
        <p role="status">couldn't open the app; you can use the web link instead.</p>
      </Show>
    </>
  );
};
