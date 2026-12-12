import { describe, expect, it, vi } from "vitest";
import { FreqholeClient } from "./FreqholeClient";
import { HttpTransport } from "./transport";
import {
  AlbumQueryResultSchema,
  ArtistQueryResultSchema,
  PlaylistQueryResultSchema,
  AlbumSearchResultSchema,
  ArtistSearchResultSchema,
  PlaylistSearchResultSchema,
  SongQueryResultSchema,
  SongSearchResultSchema,
  SuggestionSchema,
  VideoSchema,
  VideoSearchResultSchema,
  VideoSeriesSearchResultSchema,
  VideoSeriesSchema,
  LibraryAvailabilityRevisionSchema,
  OfflineMediaSummarySchema,
} from "./codegen/schema";
import { routes } from "./codegen/routes";

describe("source availability annotations", () => {
  it("HTTP observes revisions on the requested response without issuing a revision request", async () => {
    const summary = { songs: true, albums: false, artists: true, videos: false, series: true };
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      success: true,
      data: summary,
      library_availability_revision: "updated",
    })));
    vi.stubGlobal("fetch", fetch);
    const observe = vi.fn();
    try {
      const client = new FreqholeClient(new HttpTransport("https://library.test"), observe);
      await expect(client.music.libraryOfflineMedia()).resolves.toEqual({ success: true, data: summary });
      expect(observe).toHaveBeenCalledWith("updated", expect.any(Number));
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls[0][0]).toBe("https://library.test/api/library/offline-media");
      expect(client.transport.subscribeLibraryAvailability).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps older response envelopes compatible and ignores failed response revisions", async () => {
    const summary = { songs: false, albums: false, artists: false, videos: false, series: false };
    const transport = new HttpTransport("https://library.test");
    const request = vi.spyOn(transport, "request");
    const observe = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const client = new FreqholeClient(transport, observe);
      request.mockResolvedValue({ status: 200, body: JSON.stringify({ success: true, data: summary }) });
      expect((await client.music.libraryOfflineMedia()).success).toBe(true);
      request.mockResolvedValue({
        status: 200,
        body: JSON.stringify({
          success: false,
          errors: [{ error_type: "database_error", detail: "failed" }],
          library_availability_revision: "not-valid-state",
        }),
      });
      expect((await client.music.libraryOfflineMedia()).success).toBe(false);
      expect(observe).not.toHaveBeenCalled();
    } finally {
      request.mockRestore();
      warn.mockRestore();
    }
  });
  it("exposes a bodyless offline existence summary without browse rows or counts", () => {
    expect(routes.music.library_offline_media).toMatchObject({
      method: "GET",
      path: "/api/library/offline-media",
      req: null,
      auth: { type: "authenticated" },
    });
    const summary = { songs: true, albums: false, artists: true, videos: false, series: true };
    expect(OfflineMediaSummarySchema.parse(summary)).toEqual(summary);
    expect(OfflineMediaSummarySchema.safeParse({ songs: true }).success).toBe(false);
    expect(OfflineMediaSummarySchema.safeParse({ ...summary, songs: "true" }).success).toBe(false);
  });
  it("exposes a bodyless authenticated revision route with a validated opaque token", () => {
    expect(routes.music.library_availability_revision).toMatchObject({
      method: "GET",
      path: "/api/library/availability-revision",
      req: null,
      auth: { type: "authenticated" },
    });
    expect(LibraryAvailabilityRevisionSchema.parse({ revision: "a".repeat(64) }))
      .toEqual({ revision: "a".repeat(64) });
    expect(LibraryAvailabilityRevisionSchema.safeParse({}).success).toBe(false);
    expect(LibraryAvailabilityRevisionSchema.safeParse({ revision: false }).success).toBe(false);
  });
  for (const [name, schema] of [
    ["song", SongQueryResultSchema.pick({ is_offline: true })],
    ["video", VideoSchema.pick({ is_offline: true })],
    ["song search", SongSearchResultSchema.pick({ is_offline: true })],
    ["video search", VideoSearchResultSchema.pick({ is_offline: true })],
    ["album search", AlbumSearchResultSchema.pick({ is_offline: true })],
    ["artist search", ArtistSearchResultSchema.pick({ is_offline: true })],
    ["playlist search", PlaylistSearchResultSchema.pick({ is_offline: true })],
    ["series search", VideoSeriesSearchResultSchema.pick({ is_offline: true })],
    ["album query", AlbumQueryResultSchema.pick({ is_offline: true })],
    ["artist query", ArtistQueryResultSchema.pick({ is_offline: true })],
    ["playlist query", PlaylistQueryResultSchema.pick({ is_offline: true })],
    ["series", VideoSeriesSchema.pick({ is_offline: true })],
    ["suggestion", SuggestionSchema.pick({ is_offline: true })],
  ] as const) {
    it(`${name} accepts older peers without treating them as confirmed offline`, () => {
      expect(schema.parse({})).toEqual({ is_offline: false });
    });

    it(`${name} retains explicit source state and rejects invalid annotations`, () => {
      expect(schema.parse({ is_offline: true })).toEqual({ is_offline: true });
      expect(schema.parse({ is_offline: false })).toEqual({ is_offline: false });
      expect(schema.safeParse({ is_offline: "false" }).success).toBe(false);
      expect(schema.safeParse({ is_offline: null }).success).toBe(false);
    });
  }
});
