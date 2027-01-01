// test-only: jsdom has no layout, so this gives list viewports and rows sizes and a resize observer.
// list components mark their parts with data-list-viewport, data-list-edge, data-list-content and data-index.

export interface ListLayoutOptions {
  viewportHeight: number;
  rowHeight(row: HTMLElement): number;
  edgeHeight?: number;
}

export interface ListLayout {
  // simulates the reader scrolling the viewport.
  scrollTo(viewport: HTMLElement, top: number): void;
  // delivers a resize observation for the element, as after an image loads.
  resize(element: HTMLElement): void;
  restore(): void;
}

type Observed = { callback: ResizeObserverCallback; observer: ResizeObserver };

const descriptor = (key: string) => Object.getOwnPropertyDescriptor(HTMLElement.prototype, key);

export function stubListLayout(options: ListLayoutOptions): ListLayout {
  const observed = new Map<Element, Set<Observed>>();
  const saved = {
    offsetHeight: descriptor("offsetHeight"),
    clientHeight: descriptor("clientHeight"),
    scrollHeight: descriptor("scrollHeight"),
    scrollTo: Object.getOwnPropertyDescriptor(Element.prototype, "scrollTo"),
    ResizeObserver: globalThis.ResizeObserver,
  };

  const heightOf = (element: HTMLElement): number => {
    if (element.hasAttribute("data-index")) return options.rowHeight(element);
    if (element.hasAttribute("data-list-edge")) return options.edgeHeight ?? 0;
    if (element.hasAttribute("data-list-viewport")) return options.viewportHeight;
    return 0;
  };
  const contentHeight = (viewport: HTMLElement) => {
    const content = viewport.querySelector<HTMLElement>("[data-list-content]");
    const sized = content ? Number.parseFloat(content.style.height) : Number.NaN;
    const rows = Number.isNaN(sized)
      ? Array.from(viewport.querySelectorAll<HTMLElement>("[data-index]"), heightOf).reduce((sum, height) => sum + height, 0)
      : sized;
    const edge = viewport.querySelector<HTMLElement>("[data-list-edge]");
    return rows + (edge ? heightOf(edge) : 0);
  };
  const maxScroll = (viewport: HTMLElement) => Math.max(0, contentHeight(viewport) - options.viewportHeight);

  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get(this: HTMLElement) { return heightOf(this); } });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) { return this.hasAttribute("data-list-viewport") ? options.viewportHeight : 0; },
  });
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get(this: HTMLElement) { return this.hasAttribute("data-list-viewport") ? Math.max(options.viewportHeight, contentHeight(this)) : 0; },
  });
  const scrollTo = (viewport: HTMLElement, top: number) => {
    viewport.scrollTop = Math.min(Math.max(0, top), maxScroll(viewport));
    viewport.dispatchEvent(new Event("scroll"));
  };
  Object.defineProperty(Element.prototype, "scrollTo", {
    configurable: true,
    writable: true,
    value(this: HTMLElement, target: ScrollToOptions | number, y?: number) {
      scrollTo(this, typeof target === "number" ? (y ?? 0) : (target.top ?? this.scrollTop));
    },
  });

  const deliver = (element: Element, entry: Observed) => {
    const blockSize = heightOf(element as HTMLElement);
    const size = [{ blockSize, inlineSize: 320 }] as unknown as ResizeObserverSize[];
    entry.callback([{
      target: element,
      borderBoxSize: size,
      contentBoxSize: size,
      devicePixelContentBoxSize: size,
      contentRect: { height: blockSize, width: 320 } as DOMRectReadOnly,
    }], entry.observer);
  };
  globalThis.ResizeObserver = class {
    readonly #entry: Observed;
    constructor(callback: ResizeObserverCallback) {
      this.#entry = { callback, observer: this };
    }
    observe(element: Element) {
      const set = observed.get(element) ?? new Set();
      set.add(this.#entry);
      observed.set(element, set);
      queueMicrotask(() => {
        if (observed.get(element)?.has(this.#entry)) deliver(element, this.#entry);
      });
    }
    unobserve(element: Element) {
      observed.get(element)?.delete(this.#entry);
    }
    disconnect() {
      for (const set of observed.values()) set.delete(this.#entry);
    }
  };

  const restoreProperty = (target: object, key: string, value: PropertyDescriptor | undefined) => {
    if (value) Object.defineProperty(target, key, value);
    else Reflect.deleteProperty(target, key);
  };
  return {
    scrollTo,
    resize: element => {
      for (const entry of observed.get(element) ?? []) deliver(element, entry);
    },
    restore: () => {
      restoreProperty(HTMLElement.prototype, "offsetHeight", saved.offsetHeight);
      restoreProperty(HTMLElement.prototype, "clientHeight", saved.clientHeight);
      restoreProperty(HTMLElement.prototype, "scrollHeight", saved.scrollHeight);
      restoreProperty(Element.prototype, "scrollTo", saved.scrollTo);
      globalThis.ResizeObserver = saved.ResizeObserver;
    },
  };
}
