// @vitest-environment jsdom

import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memorySource, type ListSource, type ListStatus } from "./source.js";
import { stubListLayout, type ListLayout } from "./test-layout.js";
import { VirtualList } from "./virtual-list.jsx";

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));
const numbers = (count: number) => Array.from({ length: count }, (_, index) => `item ${index}`);

let layout: ListLayout;
let host: HTMLDivElement;
let dispose: (() => void) | undefined;
beforeEach(() => {
  layout = stubListLayout({ viewportHeight: 400, rowHeight: () => 40 });
  host = document.createElement("div");
  document.body.appendChild(host);
});
afterEach(() => {
  dispose?.();
  dispose = undefined;
  host.remove();
  layout.restore();
});

const mount = (source: ListSource<string>) => {
  dispose = render(() => (
    <VirtualList source={source} key={item => item} label="numbers" estimateSize={40}>
      {item => <span>{item()}</span>}
    </VirtualList>
  ), host);
  return {
    viewport: host.querySelector<HTMLElement>("[data-list-viewport]")!,
    rows: () => Array.from(host.querySelectorAll<HTMLElement>('[role="listitem"]')),
    count: () => host.querySelector(".hx-list__count")?.textContent?.replace(/[\u2068\u2069]/g, ""),
  };
};

describe("virtual list", () => {
  it("renders only a window of a 10,000 item source", async () => {
    const list = mount(memorySource(numbers(10_000), { chunk: 10_000 }));
    await flush();
    expect(list.rows().length).toBeGreaterThan(5);
    expect(list.rows().length).toBeLessThan(40);
    expect(list.rows()[0].textContent).toBe("item 0");
    expect(list.rows()[0].getAttribute("aria-setsize")).toBe("10000");
    layout.scrollTo(list.viewport, 40 * 5000);
    await flush();
    expect(list.rows().map(row => row.textContent)).toContain("item 5005");
    expect(list.rows().length).toBeLessThan(40);
    expect(list.count()).toBe("10,000 items");
  });

  it("loads more when the end nears", async () => {
    const list = mount(memorySource(numbers(500)));
    await flush();
    expect(list.rows()).toHaveLength(50);
    expect(list.count()).toBe("showing 50 of 500");
    layout.scrollTo(list.viewport, 40 * 50);
    await flush();
    expect(list.count()).toBe("showing 100 of 500");
  });

  it("moves focus with the keyboard and keeps the focused row while the window moves", async () => {
    const list = mount(memorySource(numbers(10_000), { chunk: 10_000 }));
    await flush();
    const first = list.rows()[0];
    expect(first.tabIndex).toBe(0);
    first.focus();
    first.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect((document.activeElement as HTMLElement).dataset.index).toBe("1");
    (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    await flush();
    const last = document.activeElement as HTMLElement;
    expect(last.dataset.index).toBe("9999");
    expect(last.textContent).toBe("item 9999");
    layout.scrollTo(list.viewport, 0);
    await flush();
    expect(list.rows().map(row => row.dataset.index)).toContain("9999");
    expect(document.activeElement).toBe(last);
    expect(list.rows().filter(row => row.tabIndex === 0)).toEqual([last]);
  });

  it("shows an error row and retries", async () => {
    const items = numbers(20);
    let shown = 10;
    let fail = true;
    let status: ListStatus = "idle";
    const listeners = new Set<() => void>();
    const source: ListSource<string> = {
      items: () => items.slice(0, shown),
      hasMore: direction => direction === "end" && shown < items.length,
      status: () => status,
      loadMore: async () => {
        if (fail) {
          fail = false;
          throw new Error("offline");
        }
        status = "idle";
        shown = 20;
        for (const listener of listeners) listener();
      },
      subscribe: listener => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const list = mount(source);
    await flush();
    expect(host.querySelector('[data-state="error"]')?.textContent).toContain("could not load more");
    host.querySelector<HTMLButtonElement>(".hx-list__retry")!.click();
    await flush();
    expect(host.querySelector('[data-state="error"]')).toBeNull();
    expect(list.rows()).toHaveLength(20);
    expect(list.count()).toBe("20 items");
  });
});
