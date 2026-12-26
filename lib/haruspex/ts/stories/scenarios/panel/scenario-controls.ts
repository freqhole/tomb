export type Tab = "friends" | "inbox" | "settings";

function findControl(root: HTMLElement, selector: string, signal: AbortSignal): Promise<HTMLElement> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    const cleanup = () => {
      observer.disconnect();
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    };
    const abort = () => { cleanup(); reject(new DOMException("scenario action cancelled", "AbortError")); };
    const check = () => {
      const element = root.querySelector<HTMLElement>(selector);
      if (element) { cleanup(); resolve(element); }
    };
    const observer = new MutationObserver(check);
    if (signal.aborted) { reject(new DOMException("scenario action cancelled", "AbortError")); return; }
    signal.addEventListener("abort", abort, { once: true });
    observer.observe(root, { childList: true, subtree: true });
    timer = setTimeout(() => { cleanup(); reject(new Error(`scenario control not found: ${selector}`)); }, 5000);
    check();
  });
}

export function createPanelScenarioControls(panel: () => HTMLElement | undefined, click: (element: HTMLElement) => void) {
  const find = (selector: string, signal: AbortSignal) => {
    const root = panel();
    if (!root) throw new Error("scenario panel is not available");
    return findControl(root, selector, signal);
  };
  const control = (name: string, signal: AbortSignal) => find(`[data-tour="${name}"]`, signal);
  const openAddFriend = async (signal: AbortSignal) => {
    // an empty friends list offers "add friend" directly; otherwise it sits in the add menu.
    const trigger = await find('[data-tour="friend-actions"], [data-tour="add-friend"]', signal);
    if (trigger.dataset.tour === "add-friend") { click(trigger); return; }
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    const id = trigger.getAttribute("aria-controls");
    if (!id) throw new Error("friend actions menu did not open");
    const item = await findControl(trigger.ownerDocument.body, `#${CSS.escape(id)} [data-tour="add-friend"]`, signal);
    item.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  };
  const openTab = async (tab: Tab | undefined, signal: AbortSignal) => {
    const trigger = await control("panel-trigger", signal);
    if (trigger.getAttribute("aria-expanded") !== "true") click(trigger);
    if (tab) {
      const button = await control(`tab-${tab}`, signal);
      if (button.getAttribute("aria-selected") !== "true") click(button);
    }
  };
  return { control, find, openAddFriend, openTab };
}
