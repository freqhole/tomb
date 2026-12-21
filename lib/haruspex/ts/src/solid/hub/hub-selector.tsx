import { createSignal, For, Show } from "solid-js";
import { hubAddress, hubKey } from "../../hub/client.js";
import type { HubSelection } from "./hub-selection.js";
import { defaultUiTranslator, type UiTranslator } from "../../i18n/index.js";

export interface HubSelectorProps {
  selection: HubSelection;
  translate?: UiTranslator;
}

export function HubSelector(props: HubSelectorProps) {
  const t = props.translate ?? defaultUiTranslator;
  const [input, setInput] = createSignal("");
  const selectedKey = () => {
    const selected = props.selection.selected();
    return selected ? hubKey(selected) : null;
  };
  return (
    <section aria-label={t("hub-region")}>
      <h2>{t("hub-title")}</h2>
      <p>{t("hub-description")}</p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void props.selection.add(input());
        }}
      >
        <label>
          {t("hub-address")}
          <input
            value={input()}
            onInput={(event) => setInput(event.currentTarget.value)}
            placeholder={t("hub-address-placeholder")}
            required
            disabled={props.selection.loading()}
          />
        </label>
        <button type="submit" disabled={props.selection.loading()}>
          {t("hub-add")}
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
                aria-pressed={hubKey(target) === selectedKey()}
                onClick={() => props.selection.select(target)}
              >
                {hubAddress(target)}
              </button>
            </li>
          )}
        </For>
      </ul>
    </section>
  );
}
