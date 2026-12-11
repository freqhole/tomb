import { afterEach, expect, it, vi } from "vitest";
import { parseBlob } from "music-metadata";
import { extractMetadata } from "./fileProcessor";

vi.mock("music-metadata", () => ({ parseBlob: vi.fn() }));
vi.mock("../../app/api/client", () => ({ getMiddenNode: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
});

it("extracts normalized track/disc tags and the transitional primary genre", async () => {
  vi.stubGlobal(
    "Audio",
    class extends EventTarget {
      duration = 180;
      set src(_url: string) {
        queueMicrotask(() => this.dispatchEvent(new Event("loadedmetadata")));
      }
    }
  );
  vi.mocked(parseBlob).mockResolvedValue({
    common: {
      genres: ["ambient", "electronic"],
      trackNumber: 7,
      discNumber: 2,
      getArtist: () => undefined,
      getArtists: () => undefined,
    },
    format: { tagTypes: [], trackInfo: [] },
    native: {},
    nativeTyped: {},
    quality: { warnings: [] },
  });

  const metadata = await extractMetadata(new File([""], "track.mp3", { type: "audio/mpeg" }));

  expect(metadata).toMatchObject({
    genre: "ambient",
    track_number: 7,
    disc_number: 2,
  });
});
