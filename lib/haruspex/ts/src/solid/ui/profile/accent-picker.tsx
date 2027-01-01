import { createSignal, createUniqueId, onMount, Show } from "solid-js";
import { logger } from "../../../log.js";
import { ACCENT_TONES, accentToHex } from "../../../state/accent-color.js";
import { useT } from "../i18n/context.jsx";
import { AccentSwatchRow, type AccentSwatchOption } from "./accent-swatch-row.jsx";

const log = logger("solid.profile.accent");

function colorToHex(value: string): string | undefined {
  if (/^#[\da-f]{6}$/iu.test(value)) return value.toLowerCase();
  if (!CSS.supports("color", value)) return undefined;
  const context = document.createElement("canvas").getContext("2d");
  if (!context) return undefined;
  context.fillStyle = value;
  context.fillRect(0, 0, 1, 1);
  const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data;
  return alpha === 255 ? accentToHex((red << 16) | (green << 8) | blue) : undefined;
}

// always expanded: the palette, a clear option and a custom color, with the current accent selected.
export function AccentPicker(props: {
  value: string;
  error?: string;
  onChange: (value: string) => void;
}) {
  const t = useT();
  const id = createUniqueId();
  const [options, setOptions] = createSignal<AccentSwatchOption[]>([]);
  const [paletteError, setPaletteError] = createSignal(false);
  let root: HTMLDivElement | undefined;
  const error = () => props.error ?? (paletteError() ? t("profile-error-accent-invalid") : undefined);
  const selected = () => props.value.toLowerCase();
  const custom = () => Boolean(props.value) && !options().some(option => option.value === selected());
  // the palette comes from the theme's css variables, so it is read again on focus or hover to follow theme changes.
  const readPalette = () => {
    // a detached element has no computed theme yet, so wait until it is in the document.
    if (!root?.isConnected) return;
    const style = getComputedStyle(root);
    const choices: AccentSwatchOption[] = [];
    for (const tone of ACCENT_TONES) {
      const value = colorToHex(style.getPropertyValue(`--hx-avatar-${tone}`).trim());
      if (value) choices.push({ value, tone, label: t(`profile-accent-${tone}`) });
    }
    if (choices.length !== ACCENT_TONES.length) {
      if (!paletteError()) log.error("palette", "invalid accent palette");
      setPaletteError(true);
      return;
    }
    setPaletteError(false);
    // keep the same swatch elements when nothing changed, so a re-read on hover never swaps them mid-click.
    const same = choices.every((choice, index) => choice.value === options()[index]?.value);
    if (!same || options().length !== choices.length) setOptions(choices);
  };
  onMount(() => requestAnimationFrame(readPalette));

  return (
    <div ref={element => { root = element; }} class="hx-accent-picker" onFocusIn={readPalette} onPointerEnter={readPalette}>
      <span id={`${id}-label`}>{t("profile-accent")}</span>
      <div class="hx-accent-picker__choices" aria-describedby={error() ? `${id}-error` : undefined}>
        <AccentSwatchRow allowNone
          options={options()}
          selected={selected()}
          onSelect={value => props.onChange(value)} />
        <span class="hx-accent-picker__custom" data-selected={custom() ? "true" : undefined}
          style={custom() ? { background: props.value } : undefined}>
          <input type="color" value={props.value || accentToHex(0)}
            aria-label={t("profile-accent-custom")} title={t("profile-accent-custom")}
            onInput={event => props.onChange(event.currentTarget.value)} />
        </span>
      </div>
      <Show when={error()}>{message => <span id={`${id}-error`} role="alert">{message()}</span>}</Show>
    </div>
  );
}
