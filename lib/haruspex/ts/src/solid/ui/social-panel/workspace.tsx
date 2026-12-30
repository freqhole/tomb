import { createSignal, onCleanup, onMount, splitProps } from "solid-js";
import { openedFriendRoute, type SocialPanelRoute } from "./route.js";
import { SocialPanel, type SocialPanelProps } from "./social-panel.jsx";
import { WorkspaceFrame } from "./workspace-layout.jsx";

export interface WorkspaceProps extends Omit<SocialPanelProps, "Flyout" | "dismissOnClickOutside" | "expandable" | "open" | "onOpenChange"> {
  class?: string;
  /** prefill add friend from the current URL or subsequent friend fragments. */
  openFriendLinks?: boolean;
}

/** fills its host; give the host a block size when embedding it in a page. */
export function Workspace(props: WorkspaceProps) {
  const [local, panel] = splitProps(props, ["class", "openFriendLinks"]);
  const [route, setRoute] = createSignal<SocialPanelRoute>();
  const select = (next: SocialPanelRoute) => {
    if (panel.route === undefined) setRoute(next);
    panel.onRouteChange?.(next);
  };
  return <WorkspaceFrame class={local.class}>
    {(open, setOpen) => {
      onMount(() => {
        if (!local.openFriendLinks) return;
        const receive = () => {
          const next = openedFriendRoute(window.location.hash);
          if (!next) return;
          select(next);
          setOpen(true);
        };
        receive();
        window.addEventListener("hashchange", receive);
        onCleanup(() => window.removeEventListener("hashchange", receive));
      });
      return <SocialPanel {...panel} route={panel.route ?? route()} onRouteChange={route() ? select : panel.onRouteChange}
        open={open()} onOpenChange={setOpen} dismissOnClickOutside={false} />;
    }}
  </WorkspaceFrame>;
}
