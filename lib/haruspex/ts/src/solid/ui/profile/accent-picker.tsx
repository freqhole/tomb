import { createSignal, createUniqueId, onCleanup, onMount, Show } from "solid-js";
import { accentToHex } from "../../../state/accent-color.js";
import { useT } from "../i18n/context.jsx";
import { AccentSwatchRow, type AccentSwatchOption, type AccentSwatchTone } from "./accent-swatch-row.jsx";

const tones: readonly AccentSwatchTone[] = ["pink", "violet", "blue", "green", "orange", "yellow", "teal", "rose"];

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

export function AccentPicker(props: {
  value: string;
  error?: string;
  onChange: (value: string) => void;
}) {
  const t = useT();
  const id = createUniqueId();
  const [open, setOpen] = createSignal(false);
  const [options, setOptions] = createSignal<AccentSwatchOption[]>([]);
  const [paletteError, setPaletteError] = createSignal(false);
  let root: HTMLDivElement | undefined;
  let trigger: HTMLButtonElement | undefined;
  const error = () => props.error ?? (paletteError() ? t("profile-error-accent-invalid") : undefined);
  const toggle = () => {
    if (open()) return setOpen(false);
    if (!root) return;
    const style = getComputedStyle(root);
    const choices: AccentSwatchOption[] = [];
    for (const tone of tones) {
      const value = colorToHex(style.getPropertyValue(`--hx-avatar-${tone}`).trim());
      if (value) choices.push({ value, tone, label: t(`profile-accent-${tone}`) });
    }
    if (choices.length !== tones.length) {
      console.error("profile accent palette contains an invalid or transparent color");
      setPaletteError(true);
      return;
    }
    setPaletteError(false);
    setOptions(choices);
    setOpen(true);
  };
  onMount(() => {
    const outside = (event: PointerEvent) => {
      if (open() && root && event.target instanceof Node && !root.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    onCleanup(() => document.removeEventListener("pointerdown", outside));
  });

  return (
    <div ref={element => { root = element; }} class="hx-accent-picker" onKeyDown={event => {
      if (open() && event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        trigger?.focus();
      }
    }}>
      <span>{t("profile-accent")}</span>
      <button ref={element => { trigger = element; }} type="button" class="hx-accent-picker__trigger"
        aria-label={t("profile-accent")} title={t("profile-accent")} aria-expanded={open()} aria-controls={id}
        aria-invalid={error() ? "true" : undefined} aria-describedby={error() ? `${id}-error` : undefined}
        style={props.value ? { "background-color": props.value } : undefined} onClick={toggle}>
        <Show when={!props.value}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 19 19 5" /></svg>
        </Show>
      </button>
      <div id={id} class="hx-accent-picker__choices" hidden={!open()}>
        <AccentSwatchRow allowNone
          options={options()}
          selected={props.value.toLowerCase()}
          onSelect={value => {
            props.onChange(value);
            setOpen(false);
            trigger?.focus();
          }} />
        <span class="hx-accent-picker__custom"
          data-selected={props.value && !options().some(option => option.value === props.value.toLowerCase()) ? "true" : undefined}>
          <input type="color" value={props.value || accentToHex(0)}
            aria-label={t("profile-accent-custom")} title={t("profile-accent-custom")}
            onInput={event => props.onChange(event.currentTarget.value)} />
        </span>
      </div>
      <Show when={error()}>{message => <span id={`${id}-error`} role="alert">{message()}</span>}</Show>
    </div>
  );
}
