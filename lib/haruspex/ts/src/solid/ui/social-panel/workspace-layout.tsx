import { batch, createContext, createSignal, onCleanup, Show, useContext, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import { useT } from "../i18n/context.jsx";

export const WORKSPACE_WIDE_REM = 45;

export const WorkspaceLayout = createContext<{
  wide: () => boolean;
  pane: () => HTMLDivElement | undefined;
  active?: () => boolean;
  activate?: () => void;
  query?: () => string;
  setQuery?: (query: string) => void;
  canExpand?: () => boolean;
  expand?: () => void;
  leave?: () => void;
  /** the sidebar head above the scrolling sections. */
  head?: () => HTMLElement | undefined;
  /** opens the profile, or its status editor, in the settings section. */
  openProfile?: (status?: boolean) => void;
  profileRequest?: () => { status: boolean } | undefined;
  onProfileRequestHandled?: () => void;
}>();

/** the same frame hosts the standalone workspace and the expandable panel. */
export function WorkspaceFrame(props: {
  class?: string;
  popover?: { expanded: () => boolean; canExpand: () => boolean; expand: () => void; leave: () => void };
  children: (open: () => boolean, setOpen: (open: boolean) => void) => JSX.Element;
}) {
  const t = useT();
  const [fits, setFits] = createSignal(false);
  const [pane, setPane] = createSignal<HTMLDivElement>();
  const [open, setOpen] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const wide = () => props.popover?.expanded() ?? fits();
  const framed = () => !props.popover || wide();
  const observe = (frame: HTMLDivElement) => {
    if (typeof ResizeObserver !== "undefined" && !props.popover) {
      const observer = new ResizeObserver(([entry]) => {
        const next = entry.contentRect.width >= WORKSPACE_WIDE_REM * parseFloat(getComputedStyle(document.documentElement).fontSize);
        if (fits() === next) return;
        const focused = document.activeElement;
        batch(() => {
          if (!next && pane()?.querySelector(".hx-workspace__detail")) setOpen(true);
          setFits(next);
        });
        if (focused instanceof HTMLElement && frame.contains(focused)) queueMicrotask(() => {
          if (document.activeElement === document.body && focused.isConnected) focused.focus({ preventScroll: true });
        });
      });
      observer.observe(frame);
      onCleanup(() => observer.disconnect());
    }

    const viewport = window.visualViewport;
    if (!viewport) return;
    // some mobile WebViews resize only the visual viewport when the keyboard opens.
    const fitKeyboard = () => {
      const editing = framed() && frame.contains(document.activeElement) && document.activeElement?.matches(".hx-chat-composer textarea");
      const visible = viewport.height + viewport.offsetTop - frame.getBoundingClientRect().top;
      frame.style.maxBlockSize = editing && viewport.scale === 1
        ? `${Math.max(0, visible)}px` : "";
    };
    const afterFocus = () => queueMicrotask(fitKeyboard);
    viewport.addEventListener("resize", fitKeyboard);
    viewport.addEventListener("scroll", fitKeyboard);
    frame.addEventListener("focusin", afterFocus);
    frame.addEventListener("focusout", afterFocus);
    onCleanup(() => {
      viewport.removeEventListener("resize", fitKeyboard);
      viewport.removeEventListener("scroll", fitKeyboard);
      frame.removeEventListener("focusin", afterFocus);
      frame.removeEventListener("focusout", afterFocus);
    });
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (props.popover || !wide() || event.defaultPrevented || event.key !== "Escape") return;
    queueMicrotask(() => {
      if (event.defaultPrevented) return;
      const back = pane()?.querySelector<HTMLElement>("[data-back], .hx-app-detail__back");
      if (back) back.click();
      else if (event.target instanceof HTMLElement)
        event.target.closest(".hx-workspace__frame")?.querySelector<HTMLElement>('[data-workspace-utility][aria-pressed="true"]')?.click();
    });
  };
  return <div class={framed() ? (props.class ? `hx-workspace ${props.class}` : "hx-workspace") : "hx-workspace-pass-through"}>
    <div class={framed() ? "hx-workspace__frame" : "hx-workspace-pass-through"} ref={observe}
      data-layout={framed() ? (wide() ? "wide" : "narrow") : undefined} onKeyDown={onKeyDown}>
      <WorkspaceLayout.Provider value={{ wide, pane, query, setQuery,
        canExpand: props.popover?.canExpand, expand: props.popover?.expand, leave: props.popover?.leave }}>
        {props.children(() => wide() || open(), setOpen)}
      </WorkspaceLayout.Provider>
      <div class="hx-workspace__pane" hidden={!wide()}>
        <div class="hx-workspace__outlet" ref={setPane} />
        <p class="hx-workspace__hint">{t("chat-conversations-empty-detail")}</p>
      </div>
    </div>
  </div>;
}

/** move the current detail, not its state, between the tab and the workspace pane. */
export function WorkspaceDetail(props: { children: JSX.Element }) {
  const layout = useContext(WorkspaceLayout);
  if (!layout) return props.children;
  const [inline, setInline] = createSignal<HTMLDivElement>();
  return <div ref={setInline} class="hx-workspace__detail-slot">
    <Show when={inline()}>
      {slot => <Portal mount={(layout.wide() && layout.active?.() !== false && layout.pane()) || slot()}>
        <div class="hx-workspace__detail" hidden={layout.wide() && layout.active?.() === false}>{props.children}</div>
      </Portal>}
    </Show>
  </div>;
}
