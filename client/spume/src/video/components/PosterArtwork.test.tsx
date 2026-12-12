// @vitest-environment jsdom

import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PosterArtwork, posterZoom } from "./PosterArtwork";

describe("poster artwork cropping", () => {
  it("fills a near-poster frame without hiding more than 50% of the image", () => {
    const zoom = posterZoom(3 / 4, 0.7);
    expect(zoom).toBeCloseTo(3 / 4 / 0.7);
    expect(1 / zoom).toBeGreaterThanOrEqual(0.5);
  });

  describe("poster caption layout", () => {
    let textHeight: number;
    let dispose: (() => void) | undefined;
    let resize: () => void;
    const observed: Element[] = [];
    const disconnect = vi.fn();

    beforeEach(() => {
      textHeight = 64;
      observed.length = 0;
      disconnect.mockClear();
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(callback: () => void) {
            resize = callback;
          }
          observe(element: Element) {
            observed.push(element);
          }
          disconnect = disconnect;
        }
      );
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
        this: HTMLElement
      ) {
        return new DOMRect(0, 0, 200, this.hasAttribute("data-caption") ? textHeight : 300);
      });
      vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(200);
      vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(300);
    });

    afterEach(() => {
      dispose?.();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    function artwork() {
      const host = document.createElement("div");
      let caption: HTMLDivElement | undefined;
      dispose = render(
        () => (
          <div>
            <PosterArtwork caption={() => caption}>
              <img alt="poster" />
            </PosterArtwork>
            <div ref={caption} data-caption />
          </div>
        ),
        host
      );
      return host.querySelector("img")!.parentElement!;
    }

    it("reserves the measured caption height before fitting the image", () => {
      const frame = artwork();
      expect(frame.style.bottom).toBe("64px");
      expect(Number(frame.style.getPropertyValue("--poster-zoom"))).toBeCloseTo(300 / 236);
      expect(observed).toHaveLength(2);
    });

    it("refits the image when caption metadata changes height and releases observers", () => {
      const frame = artwork();
      textHeight = 160;
      resize();
      expect(frame.style.bottom).toBe("160px");
      expect(Number(frame.style.getPropertyValue("--poster-zoom"))).toBeCloseTo(2);
      dispose?.();
      dispose = undefined;
      expect(disconnect).toHaveBeenCalledOnce();
    });
  });

  it("caps cropping at the 50% boundary instead of switching back abruptly", () => {
    expect(posterZoom(1, 0.51)).toBeCloseTo(1 / 0.51);
    expect(posterZoom(1, 0.5)).toBeCloseTo(2);
    expect(posterZoom(1, 0.49)).toBeCloseTo(2);
  });

  it.each([16 / 9, 1, 1 / 2])(
    "limits cropping for aspect ratio %s while still reducing empty space",
    (ratio) => {
      const zoom = posterZoom(ratio, 2 / 3);
      expect(zoom).toBeGreaterThan(1);
      expect(1 / zoom).toBeGreaterThanOrEqual(0.5);
    }
  );
});
