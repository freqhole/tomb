import { createContext, createSignal, Show, useContext, type JSX } from "solid-js";
import { Portal } from "solid-js/web";

export const WorkspaceLayout = createContext<{
  wide: () => boolean;
  pane: () => HTMLDivElement | undefined;
  active?: () => boolean;
  activate?: () => void;
  query?: () => string;
  setQuery?: (query: string) => void;
  /** the sidebar head above the scrolling sections. */
  head?: () => HTMLElement | undefined;
  /** opens the profile, or its status editor, in the settings section. */
  openProfile?: (status?: boolean) => void;
  profileRequest?: () => { status: boolean } | undefined;
  onProfileRequestHandled?: () => void;
}>();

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
