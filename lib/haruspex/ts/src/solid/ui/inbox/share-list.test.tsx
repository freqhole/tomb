// @vitest-environment jsdom

import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import { UiI18nProvider } from "../i18n/context.jsx";
import { ShareList, type ShareItem } from "./share-list.jsx";

const shares: ShareItem[] = [
  { id: "mix", rev: 2, kind: "share", title: "a mix from sluggo", subtitle: "tape swap radio", safe: true, action: "open", app: "playlistz", unread: true },
  { id: "poster", rev: 1, kind: "share", title: "a poster", safe: true, action: "open", app: "canvas" },
  { id: "flyer", rev: 1, kind: "flyer-invite", title: "an unknown item", safe: false },
];

let cleanup: (() => void) | undefined;
afterEach(() => { cleanup?.(); vi.useRealTimers(); });

function mount(onAction = vi.fn()) {
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => (
    <UiI18nProvider translate={(key, ...args) => args[0] ? `${key}:${Object.values(args[0]).join(",")}` : key}>
      <ShareList shares={shares} onAction={onAction} undoMs={1000} />
    </UiI18nProvider>
  ), host);
  cleanup = () => { dispose(); host.remove(); };
  const titles = () => Array.from(host.querySelectorAll('[role="listitem"] .hx-share-row__title')).map(node => node.textContent);
  const chip = (label: string) => Array.from(host.querySelectorAll<HTMLButtonElement>(".hx-filter-chips__chip")).find(node => node.textContent?.startsWith(label))!;
  return { host, onAction, titles, chip };
}

it("filters by search, app and unread, and opens only known safe shares", () => {
  const ui = mount();
  expect(ui.titles()).toEqual(["a mix from sluggo", "a poster", "an unknown item"]);
  expect(ui.host.querySelectorAll("[data-openable]")).toHaveLength(2);
  ui.chip("inbox-share-unread").click();
  expect(ui.titles()).toEqual(["a mix from sluggo"]);
  ui.chip("canvas").click();
  expect(ui.titles()).toEqual(["a poster"]);
  ui.chip("canvas").click();
  const search = ui.host.querySelector<HTMLInputElement>('input[type="search"]')!;
  search.value = "unknown";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  expect(ui.titles()).toEqual(["an unknown item"]);
  search.value = "radio";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  ui.host.querySelector<HTMLButtonElement>("[data-openable] [data-row-trigger]")!.click();
  expect(ui.onAction).toHaveBeenCalledExactlyOnceWith("mix", "open", 2);
});

it("hides a dismissed share at once, undoes it, and sends dismiss when the toast closes", () => {
  vi.useFakeTimers();
  const ui = mount();
  const dismiss = (title: string) => {
    const item = Array.from(ui.host.querySelectorAll<HTMLElement>('[role="listitem"]')).find(node => node.querySelector(".hx-share-row__title")?.textContent === title)!;
    item.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
  };
  dismiss("a poster");
  expect(ui.titles()).toEqual(["a mix from sluggo", "an unknown item"]);
  expect(ui.host.querySelector('[role="status"]')?.textContent).toContain("inbox-share-dismissed:a poster");
  Array.from(ui.host.querySelectorAll<HTMLButtonElement>('[role="status"] button')).find(node => node.textContent === "inbox-share-undo")!.click();
  expect(ui.titles()).toEqual(["a mix from sluggo", "a poster", "an unknown item"]);
  vi.advanceTimersByTime(2000);
  expect(ui.onAction).not.toHaveBeenCalled();

  dismiss("an unknown item");
  vi.advanceTimersByTime(1000);
  expect(ui.onAction).toHaveBeenCalledExactlyOnceWith("flyer", "dismiss", 1);
  expect(ui.titles()).toEqual(["a mix from sluggo", "a poster"]);
  expect(ui.host.querySelector('[role="status"]')?.textContent).toBe("");
});
