import { batch, createSignal, onCleanup, splitProps } from "solid-js";
import { useT } from "../i18n/context.jsx";
import { SocialPanel, type SocialPanelProps } from "./social-panel.jsx";
import { WorkspaceLayout } from "./workspace-layout.jsx";

export interface WorkspaceProps extends Omit<SocialPanelProps, "Flyout" | "dismissOnClickOutside" | "open" | "onOpenChange"> {
  class?: string;
}

/** fills its host; give the host a block size when embedding it in a page. */
export function Workspace(props: WorkspaceProps) {
  const [local, panel] = splitProps(props, ["class"]);
  const t = useT();
  const [wide, setWide] = createSignal(false);
  const [pane, setPane] = createSignal<HTMLDivElement>();
  const [open, setOpen] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const observe = (frame: HTMLDivElement) => {
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const next = getComputedStyle(frame).getPropertyValue("--hx-workspace-layout").trim() === "wide";
      if (wide() === next) return;
      const focused = document.activeElement;
      batch(() => {
        if (wide() && !next && pane()?.querySelector(".hx-workspace__detail")) setOpen(true);
        setWide(next);
      });
      if (focused instanceof HTMLElement && frame.contains(focused)) queueMicrotask(() => {
        if (document.activeElement === document.body && focused.isConnected) focused.focus({ preventScroll: true });
      });
    });
    observer.observe(frame);
    onCleanup(() => observer.disconnect());

    const viewport = window.visualViewport;
    if (!viewport) return;
    // some mobile WebViews resize only the visual viewport when the keyboard opens.
    const fitKeyboard = () => {
      const editing = frame.contains(document.activeElement) && document.activeElement?.matches(".hx-chat-composer textarea");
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
    if (!wide() || event.defaultPrevented) return;
    if (event.key === "Escape") {
      queueMicrotask(() => {
        if (event.defaultPrevented) return;
        const back = pane()?.querySelector<HTMLElement>("[data-back], .hx-app-detail__back");
        if (back) back.click();
        else if (event.target instanceof HTMLElement)
          event.target.closest(".hx-workspace__frame")?.querySelector<HTMLElement>('[data-workspace-utility][aria-pressed="true"]')?.click();
      });
    }
  };
  return <div class={local.class ? `hx-workspace ${local.class}` : "hx-workspace"}>
    <div class="hx-workspace__frame" ref={observe} data-layout={wide() ? "wide" : "narrow"}
      data-mixed-groups={props.groups !== "tab" ? "" : undefined} onKeyDown={onKeyDown}>
      <WorkspaceLayout.Provider value={{ wide, pane, query, setQuery }}>
        <SocialPanel {...panel} open={wide() || open()} onOpenChange={setOpen}
          dismissOnClickOutside={false} />
      </WorkspaceLayout.Provider>
      <div class="hx-workspace__pane" hidden={!wide()}>
        <div class="hx-workspace__outlet" ref={setPane} />
        <p class="hx-workspace__hint">{t("chat-conversations-empty-detail")}</p>
      </div>
    </div>
  </div>;
}
