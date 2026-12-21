import { createUniqueId, Show } from "solid-js";
import { joinClasses } from "../join-classes.js";
import { useT } from "../i18n/context.jsx";

export type RequestBoxName = "inbox" | "outbox";

export interface RequestBoxHeaderClasses {
  root?: string;
  tabs?: string;
  tab?: string;
  count?: string;
  tools?: string;
  tool?: string;
}

export interface RequestBoxHeaderProps {
  selected: RequestBoxName;
  inboxCount: number;
  showResolved: boolean;
  clearDisabled?: boolean;
  onSelect: (box: RequestBoxName) => void;
  onToggleResolved: (showResolved: boolean) => void;
  onClearAll: () => void;
  /** prefix for the tab ids (`${idPrefix}-inbox`), so a host can label its tab panel. */
  idPrefix?: string;
  /** id of the tab panel the tabs control. */
  panelId?: string;
  class?: string;
  classes?: RequestBoxHeaderClasses;
}

const boxes: readonly RequestBoxName[] = ["inbox", "outbox"];

export function RequestBoxHeader(props: RequestBoxHeaderProps) {
  const t = useT();
  const fallbackId = createUniqueId();
  const prefix = () => props.idPrefix ?? fallbackId;
  let tablist: HTMLDivElement | undefined;

  const focusBox = (box: RequestBoxName) => {
    props.onSelect(box);
    tablist?.querySelector<HTMLButtonElement>(`[data-box="${box}"]`)?.focus();
  };

  return (
    <div class={joinClasses("hx-request-box-header", props.classes?.root, props.class)}>
      <div
        ref={element => (tablist = element)}
        role="tablist"
        aria-label={t("requests-boxes")}
        class={joinClasses("hx-request-box-header__tabs", props.classes?.tabs)}
      >
        {boxes.map(box => {
          const selected = () => props.selected === box;
          return (
            <button
              type="button"
              role="tab"
              id={`${prefix()}-${box}`}
              data-box={box}
              class={joinClasses("hx-request-box-header__tab", props.classes?.tab)}
              aria-selected={selected() ? "true" : "false"}
              aria-controls={props.panelId}
              tabIndex={selected() ? 0 : -1}
              onClick={() => {
                if (!selected()) props.onSelect(box);
              }}
              onKeyDown={event => {
                if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
                  event.preventDefault();
                  focusBox(box === "inbox" ? "outbox" : "inbox");
                }
              }}
            >
              {t(`requests-box-${box}`)}
              <Show when={box === "inbox" && props.inboxCount > 0}>
                {" "}<span class={joinClasses("hx-request-box-header__count", props.classes?.count)}>({props.inboxCount})</span>
              </Show>
            </button>
          );
        })}
      </div>
      <div class={joinClasses("hx-request-box-header__tools", props.classes?.tools)}>
        <button
          type="button"
          class={joinClasses("hx-request-box-header__tool", props.classes?.tool)}
          aria-pressed={props.showResolved ? "true" : "false"}
          onClick={() => props.onToggleResolved(!props.showResolved)}
        >
          {t(props.showResolved ? "requests-box-hide-resolved" : "requests-box-show-resolved")}
        </button>
        <button
          type="button"
          class={joinClasses("hx-request-box-header__tool", props.classes?.tool)}
          disabled={props.clearDisabled}
          onClick={() => props.onClearAll()}
        >
          {t("requests-box-clear-all")}
        </button>
      </div>
    </div>
  );
}
