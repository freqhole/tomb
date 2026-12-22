import { createSignal, For, Show } from "solid-js";
import { lychgateAddress, lychgateKey } from "../../lychgate/client.js";
import type { LychgateSelection } from "./lychgate-selection.js";
import { useT } from "../ui/i18n/context.jsx";

export interface LychgateSelectorProps {
  selection: LychgateSelection;
}

export function LychgateSelector(props: LychgateSelectorProps) {
  const t = useT();
  const [input, setInput] = createSignal("");
  const selectedKey = () => {
    const selected = props.selection.selected();
    return selected ? lychgateKey(selected) : null;
  };
  return (
    <section aria-label={t("lychgate-region")}>
      <h2>{t("lychgate-title")}</h2>
      <p>{t("lychgate-description")}</p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void props.selection.add(input());
        }}
      >
        <label>
          {t("lychgate-address")}
          <input
            value={input()}
            onInput={(event) => setInput(event.currentTarget.value)}
            placeholder={t("lychgate-address-placeholder")}
            required
            disabled={props.selection.loading()}
          />
        </label>
        <button type="submit" disabled={props.selection.loading()}>
          {t("lychgate-add")}
        </button>
      </form>
      <Show when={props.selection.error()}>
        <p role="alert">{props.selection.error()}</p>
      </Show>
      <ul>
        <For each={props.selection.targets()}>
          {(target) => (
            <li>
              <button
                type="button"
                aria-pressed={lychgateKey(target) === selectedKey()}
                onClick={() => props.selection.select(target)}
              >
                {lychgateAddress(target)}
              </button>
            </li>
          )}
        </For>
      </ul>
    </section>
  );
}
