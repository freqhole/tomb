import { Combobox as KCombobox } from "@kobalte/core/combobox";
import { createMemo, createSignal, onMount } from "solid-js";
import { useT } from "../../i18n/context.jsx";
import { Icon } from "../../primitives/index.js";
import { FloatingTheme } from "../floating-theme.jsx";

interface ComboboxOption {
  value: string;
  label: string;
  create?: boolean;
}

export interface ComboboxProps {
  /** names the field; also shown as its placeholder. */
  label: string;
  options: readonly string[];
  onSelect: (value: string) => void;
  /** when set, text that matches no option is offered as a new entry. */
  onCreate?: (value: string) => void;
  createLabel?: (value: string) => string;
  /** escape on a closed list, or leaving the field while it is empty. */
  onCancel?: (reason: "escape" | "blur") => void;
  showAllLabel?: string;
  autofocus?: boolean;
  maxLength?: number;
}

/** a text field that suggests matching options as you type; the chevron shows them all. */
export function Combobox(props: ComboboxProps) {
  const t = useT();
  const [text, setText] = createSignal("");
  const [open, setOpen] = createSignal(false);
  const [trigger, setTrigger] = createSignal<HTMLElement>();
  let input: HTMLInputElement | undefined;
  let content: HTMLElement | undefined;
  const items = createMemo<ComboboxOption[]>(() => {
    const typed = text().trim();
    const needle = typed.toLocaleLowerCase();
    const matches = props.options
      .filter(option => !needle || option.toLocaleLowerCase().includes(needle))
      .map(option => ({ value: option, label: option }));
    const exact = props.options.some(option => option.toLocaleLowerCase() === needle);
    if (!props.onCreate || !typed || exact) return matches;
    return [...matches, { value: typed, label: props.createLabel?.(typed) ?? typed, create: true }];
  });
  const choose = (option: ComboboxOption) => {
    setText("");
    if (option.create) props.onCreate?.(option.value);
    else props.onSelect(option.value);
  };
  onMount(() => { if (props.autofocus) queueMicrotask(() => input?.focus()); });

  return <KCombobox<ComboboxOption>
    options={items()} optionValue="value" optionTextValue="value" optionLabel="label"
    defaultFilter={() => true} value={null} onChange={option => { if (option) choose(option); }}
    onInputChange={setText} onOpenChange={setOpen} triggerMode="focus" noResetInputOnBlur placeholder={props.label}
    itemComponent={item => <KCombobox.Item item={item.item} data-create={item.item.rawValue.create ? "" : undefined}>
      <KCombobox.ItemLabel>{item.item.rawValue.label}</KCombobox.ItemLabel>
    </KCombobox.Item>}>
    <div data-hxp="text-field" data-hx-pattern="combobox" ref={setTrigger}
      onFocusOut={event => {
        const next = event.relatedTarget as Node | null;
        // switching windows blurs too; only leaving the field within the page cancels.
        if (!document.hasFocus() || (next && (event.currentTarget.contains(next) || content?.contains(next)))) return;
        if (!text().trim()) props.onCancel?.("blur");
      }}>
      <KCombobox.Label as="label" data-visually-hidden>{props.label}</KCombobox.Label>
      <KCombobox.Control data-field-control>
        <KCombobox.Input ref={element => { input = element; }} maxLength={props.maxLength} onKeyDown={event => {
          if (event.key === "Escape" && !open()) {
            event.preventDefault();
            props.onCancel?.("escape");
          } else if (event.key === "Enter" && !content?.querySelector("[data-highlighted]")) {
            const typed = text().trim().toLocaleLowerCase();
            const option = items().find(item => item.value.toLocaleLowerCase() === typed) ?? items().find(item => item.create);
            if (option) {
              event.preventDefault();
              choose(option);
            }
          }
        }} />
        <KCombobox.Trigger data-hxp="button" data-variant="ghost" data-icon-only
          aria-label={props.showAllLabel ?? t("combobox-show-all")}>
          <Icon name="chevron-down" />
        </KCombobox.Trigger>
      </KCombobox.Control>
    </div>
    <KCombobox.Portal>
      <FloatingTheme trigger={trigger()}>
        <KCombobox.Content data-hx-pattern="menu" ref={element => { content = element; }}>
          <KCombobox.Listbox />
        </KCombobox.Content>
      </FloatingTheme>
    </KCombobox.Portal>
  </KCombobox>;
}
