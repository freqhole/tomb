import { ContextMenu as KContextMenu, useContextMenuContext } from "@kobalte/core/context-menu";
import { DropdownMenu } from "@kobalte/core/dropdown-menu";
import { useMenuContext } from "@kobalte/core/menu";
import { createSignal, createUniqueId, For, Show, splitProps, type JSX } from "solid-js";
import { Button, type ButtonProps, Icon, type IconName } from "../../primitives/index.js";
import { FloatingTheme } from "../floating-theme.jsx";

export interface MenuAction {
  id: string;
  label: string;
  onSelect: () => void;
  icon?: IconName;
  disabled?: boolean;
  danger?: boolean;
  tourId?: string;
}

export interface MenuProps {
  label: string;
  items: readonly MenuAction[];
  icon?: IconName;
  disabled?: boolean;
  tourId?: string;
  variant?: ButtonProps["variant"];
  // controlled open state, for hosts that also open the menu from a right click or a long press.
  open?: boolean;
  onOpenChange?(open: boolean): void;
  // where the menu opens while set (a right click or a press point); otherwise under the button.
  anchor?: { x: number; y: number };
}

export interface ContextMenuProps {
  items: readonly MenuAction[];
  trigger?: Omit<ButtonProps, "children" | "onContextMenu">;
  onOpenChange?: (open: boolean) => void;
  children?: JSX.Element;
}

function MenuItems(props: { items: readonly MenuAction[] }) {
  // both Kobalte menus share the same item implementation and context.
  return <For each={props.items}>{item => <DropdownMenu.Item
    textValue={item.label} disabled={item.disabled} onSelect={item.onSelect} data-danger={item.danger ? "" : undefined}
    data-tour={item.tourId}>
    <Show when={item.icon}>{icon => <Icon name={icon()} />}</Show>
    {item.label}
  </DropdownMenu.Item>}</For>;
}

export function Menu(props: MenuProps) {
  const [trigger, setTrigger] = createSignal<HTMLButtonElement>();
  return <DropdownMenu modal={false} placement="bottom-start" open={props.open} onOpenChange={props.onOpenChange}
    getAnchorRect={element => props.anchor ? { ...props.anchor, width: 0, height: 0 } : element?.getBoundingClientRect()}>
    <DropdownMenu.Trigger as={Button} ref={setTrigger} variant={props.variant ?? "ghost"} aria-label={props.label}
      title={props.icon ? props.label : undefined}
      disabled={props.disabled || !props.items.length} data-icon-only={props.icon ? "" : undefined} data-tour={props.tourId}>
      <Show when={props.icon} fallback={props.label}>{icon => <Icon name={icon()} />}</Show>
    </DropdownMenu.Trigger>
    <DropdownMenu.Portal>
      <FloatingTheme trigger={trigger()}>
        <DropdownMenu.Content data-hx-pattern="menu" onCloseAutoFocus={() => {
          // an item that moved focus elsewhere (a search field, a form) keeps it. kobalte refocuses the trigger right
          // after this handler unless it saw a focus-outside event, which an unfocused window never sends.
          const active = document.activeElement;
          if (active instanceof HTMLElement && active !== document.body && active !== trigger() && !active.closest('[data-hx-pattern="menu"]')) {
            queueMicrotask(() => active.focus({ preventScroll: true }));
          }
        }}><MenuItems items={props.items} /></DropdownMenu.Content>
      </FloatingTheme>
    </DropdownMenu.Portal>
  </DropdownMenu>;
}

function ContextTrigger(props: ButtonProps & { "data-disabled"?: string }) {
  const context = useContextMenuContext();
  const menu = useMenuContext();
  const [local, button] = splitProps(props, ["onKeyDown"]);
  return <Button {...button} disabled={props["data-disabled"] !== undefined} onKeyDown={event => {
    const handler = local.onKeyDown;
    if (typeof handler === "function") handler(event);
    else if (handler) handler[0](handler[1], event);
    if (event.defaultPrevented || !button["aria-haspopup"] ||
      (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10"))) return;
    event.preventDefault();
    if (event.repeat) return;
    const rect = event.currentTarget.getBoundingClientRect();
    context.setAnchorRect({ x: rect.left + rect.width / 2, y: rect.bottom });
    menu.open("first");
  }} />;
}

export function ContextMenu(props: ContextMenuProps) {
  const [trigger, setTrigger] = createSignal<HTMLButtonElement>();
  const [open, setOpen] = createSignal(false);
  const id = createUniqueId();
  const triggerId = () => props.trigger?.id ?? `${id}-trigger`;
  return <KContextMenu modal={false} onOpenChange={value => {
    setOpen(value);
    props.onOpenChange?.(value);
  }}>
    <KContextMenu.Trigger as={ContextTrigger} variant="ghost" {...props.trigger} id={triggerId()} ref={element => {
      setTrigger(element);
      const ref = props.trigger?.ref;
      if (typeof ref === "function") ref(element);
    }} disabled={props.trigger?.disabled} aria-haspopup={props.items.length ? "menu" : undefined}
    aria-expanded={props.items.length ? open() : undefined} aria-controls={open() ? id : undefined}
    onContextMenu={event => { if (!props.items.length) event.preventDefault(); }}>{props.children}</KContextMenu.Trigger>
    <KContextMenu.Portal>
      <FloatingTheme trigger={trigger()}>
        <KContextMenu.Content id={id} aria-labelledby={props.trigger?.["aria-labelledby"] ?? triggerId()}
          data-hx-pattern="menu" onCloseAutoFocus={event => {
          if (!event.defaultPrevented && document.activeElement === document.body) trigger()?.focus({ preventScroll: true });
        }}><MenuItems items={props.items} /></KContextMenu.Content>
      </FloatingTheme>
    </KContextMenu.Portal>
  </KContextMenu>;
}
