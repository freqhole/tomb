import { describe, expect, it } from "vitest";
import { posterZoom } from "./PosterArtwork";

describe("poster artwork cropping", () => {
  it("fills a near-poster frame without hiding more than 33% of the image", () => {
    const zoom = posterZoom(3 / 4, 0.7);
    expect(zoom).toBeCloseTo(3 / 4 / 0.7);
    expect(1 / zoom).toBeGreaterThanOrEqual(0.67);
  });

  it("caps cropping at the 33% boundary instead of switching back abruptly", () => {
    expect(posterZoom(1, 0.67)).toBeCloseTo(1 / 0.67);
    expect(posterZoom(1, 0.66)).toBeCloseTo(1 / 0.67);
  });

  it.each([16 / 9, 1, 1 / 2])(
    "limits cropping for aspect ratio %s while still reducing empty space",
    (ratio) => {
      const zoom = posterZoom(ratio, 2 / 3);
      expect(zoom).toBeGreaterThan(1);
      expect(1 / zoom).toBeGreaterThanOrEqual(0.67);
    }
  );
});
