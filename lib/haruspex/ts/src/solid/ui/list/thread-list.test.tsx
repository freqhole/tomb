// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ListSource } from "./source.js";
import { stubListLayout, type ListLayout } from "./test-layout.js";
import { ThreadList, type ThreadStart } from "./thread-list.jsx";

const ROW = 40;
const EDGE = 30;
const VIEWPORT = 400;
const settle = async () => {
  for (let frame = 0; frame < 5; frame++) await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
};
// newest first, like a thread source.
const messages = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => `m${to - 1 - index}`);

let layout: ListLayout | undefined;
let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  layout?.restore();
  document.body.innerHTML = "";
});

function mount(initial: string[], options: { startAt?: ThreadStart; heights?: Map<string, number>; onLoad?: () => void } = {}) {
  const heights = options.heights ?? new Map<string, number>();
  layout = stubListLayout({ viewportHeight: VIEWPORT, edgeHeight: EDGE, rowHeight: row => heights.get(row.textContent ?? "") ?? ROW });
  const [items, setItems] = createSignal(initial);
  const [more, setMore] = createSignal(true);
  const loadMore = vi.fn(async () => options.onLoad?.());
  const source: ListSource<string> = { items, hasMore: direction => direction === "end" && more(), loadMore, status: () => "idle" };
  const onOffsetChange = vi.fn();
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => (
    <ThreadList
      source={source}
      key={item => item}
      label="history"
      startAt={options.startAt}
      follows={item => item.startsWith("own")}
      onOffsetChange={onOffsetChange}
    >
      {item => <span>{item()}</span>}
    </ThreadList>
  ), host);
  const viewport = host.querySelector<HTMLElement>("[data-list-viewport]")!;
  const rows = () => Array.from(host.querySelectorAll<HTMLElement>('[role="listitem"]'));
  const top = (row: HTMLElement) => {
    const moved = /translateY\((-?[\d.]+)px\)/.exec(row.style.transform);
    if (moved) return EDGE + Number(moved[1]);
    let offset = EDGE;
    for (let previous = row.previousElementSibling; previous; previous = previous.previousElementSibling) offset += (previous as HTMLElement).offsetHeight;
    return offset;
  };
  const row = (text: string) => rows().find(candidate => candidate.textContent === text);
  // the first row whose top is in view, with its distance from the top of the viewport.
  const firstVisible = () => {
    const visible = rows().find(candidate => top(candidate) >= viewport.scrollTop)!;
    return { text: visible.textContent, offset: top(visible) - viewport.scrollTop };
  };
  const offsetOf = (text: string) => top(row(text)!) - viewport.scrollTop;
  const atEnd = () => viewport.scrollTop >= viewport.scrollHeight - VIEWPORT - 1;
  const jump = () => host.querySelector<HTMLButtonElement>(".hx-thread-list__jump");
  return { items, setItems, setMore, loadMore, onOffsetChange, viewport, rows, row, firstVisible, offsetOf, atEnd, jump, heights, layout };
}

describe("thread list", () => {
  it("opens at the latest item, shows the start edge and loads older items near the top", async () => {
    const thread = mount(messages(0, 30));
    await settle();
    expect(thread.atEnd()).toBe(true);
    expect(thread.rows().at(-1)?.textContent).toBe("m29");
    expect(thread.loadMore).not.toHaveBeenCalled();
    thread.layout.scrollTo(thread.viewport, 20);
    expect(thread.loadMore).toHaveBeenCalledExactlyOnceWith("end");
    expect(thread.onOffsetChange).toHaveBeenLastCalledWith(20);
    thread.setMore(false);
    expect(document.querySelector('[data-edge="start"]')).not.toBeNull();
  });

  it("keeps the visible item in place when 50 older items are prepended mid-thread", async () => {
    const thread = mount(messages(50, 110));
    await settle();
    thread.layout.scrollTo(thread.viewport, 900);
    await settle();
    const before = thread.firstVisible();
    thread.setItems(messages(0, 110));
    await settle();
    expect(thread.rows().length).toBeLessThan(60);
    expect(thread.offsetOf(before.text!)).toBe(before.offset);
  });

  it("does not move the view when a row above it grows after measuring", async () => {
    const thread = mount(messages(0, 200));
    await settle();
    let lastScroll = performance.now();
    thread.viewport.addEventListener("scroll", () => { lastScroll = performance.now(); });
    thread.layout.scrollTo(thread.viewport, 4000);
    // while the reader is still scrolling up, the virtualizer leaves re-measured rows alone.
    await vi.waitFor(() => expect(performance.now() - lastScroll).toBeGreaterThan(200));
    const before = thread.firstVisible();
    const above = thread.rows()[thread.rows().findIndex(row => row.textContent === before.text) - 2];
    thread.heights.set(above.textContent!, 240);
    thread.layout.resize(above);
    await settle();
    expect(thread.offsetOf(before.text!)).toBe(before.offset);
  });

  it("follows new items at the latest item and counts them on the jump control when scrolled up", async () => {
    const thread = mount(messages(0, 200));
    await settle();
    thread.setItems(["m200", ...thread.items()]);
    await settle();
    expect(thread.atEnd()).toBe(true);
    expect(thread.row("m200")).toBeDefined();

    thread.layout.scrollTo(thread.viewport, 2000);
    await settle();
    thread.setItems(["m202", "m201", ...thread.items()]);
    await settle();
    expect(thread.atEnd()).toBe(false);
    expect(thread.jump()?.textContent?.replace(/[\u2068\u2069]/g, "")).toBe("2 new messages");
    thread.jump()!.click();
    await settle();
    expect(thread.atEnd()).toBe(true);
    expect(thread.jump()).toBeNull();

    thread.layout.scrollTo(thread.viewport, 2000);
    thread.setItems(["own1", ...thread.items()]);
    await settle();
    expect(thread.atEnd()).toBe(true);
  });

  it("opens at a saved offset or with the given item at the top", async () => {
    // rows above a windowed offset are only estimated, so an exact offset is for threads rendered in full.
    const saved = mount(messages(0, 60), { startAt: { offset: 1234 } });
    await settle();
    expect(saved.viewport.scrollTop).toBe(1234);
    dispose?.();
    layout?.restore();
    document.body.innerHTML = "";

    const marked = mount(messages(0, 200), { startAt: { key: "m120" } });
    await settle();
    expect(marked.offsetOf("m120")).toBe(0);
  });

  it("stays responsive with 10,000 items", async () => {
    const started = performance.now();
    const thread = mount(messages(0, 10_000));
    await settle();
    expect(thread.atEnd()).toBe(true);
    expect(thread.rows().length).toBeLessThan(40);
    thread.setItems(["m10000", ...thread.items()]);
    await settle();
    expect(thread.row("m10000")).toBeDefined();
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
