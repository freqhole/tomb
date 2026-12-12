import { beforeEach, describe, expect, it, vi } from "vitest";
import { schema } from "@freqhole/api-client";
import { RemoteVideoDataSource } from "./remoteSource";

const { queryVideos } = vi.hoisted(() => ({ queryVideos: vi.fn() }));
vi.mock("../../../app/api/client", () => ({
  getClientForRemote: async () => ({ video: { queryVideos } }),
  isNetworkError: () => false,
}));
vi.mock("../../../music/data/remote/remoteSource", () => ({
  RemoteOfflineError: class extends Error {},
}));

beforeEach(() => {
  queryVideos.mockReset();
  queryVideos.mockResolvedValue({
    success: true,
    data: { items: [], total_count: 0, has_more: false, offset: 0 },
  });
});

describe("video collection query contract", () => {
  it.each([true, false])(
    "preserves media filter mode %s and an empty content selection",
    async (include) => {
      const source = new RemoteVideoDataSource({
        remote_id: "remote",
        base_url: "https://example.com",
      });
      await source.getVideos({
        beloved: include,
        top_rated: include,
        content_types: [],
        sort_by: "rating",
      });
      const request = schema.QueryVideosRequestSchema.parse(queryVideos.mock.calls[0][0]);
      expect(request.params.filters).toMatchObject({
        beloved: include,
        top_rated: include,
        content_types: [],
      });
      expect(request.params.sort_by).toBe("rating");
    }
  );
  it.each([true, false, undefined])(
    "forwards grouping %s as a typed request field",
    async (group) => {
      const source = new RemoteVideoDataSource({
        remote_id: "remote",
        base_url: "https://example.com",
      });
      await source.getVideos({ group_collections: group, hide_offline: true });
      const request = schema.QueryVideosRequestSchema.parse(queryVideos.mock.calls[0][0]);
      expect(request.group_collections).toBe(group ?? false);
      expect(request.params.filters.hide_offline).toBe(true);
      expect(Object.hasOwn(request.params.filters, "group_collections")).toBe(false);
    }
  );
});
