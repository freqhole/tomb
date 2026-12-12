// @vitest-environment jsdom
import { render } from "solid-js/web";
import type { JSX } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VideoSeriesCard } from "./VideoSeriesCard";
import { VideoAlbumItem } from "./VideoAlbumItem";
import type { VideoSeries } from "../data/types";

vi.mock("../../components/media/MediaImage", () => ({ MediaImage: () => null }));
vi.mock("./PosterArtwork", () => ({
  PosterArtwork: (props: { children: JSX.Element }) => props.children,
}));
vi.mock("../../components/ratings/FavoriteHeart", () => ({ FavoriteHeart: () => null }));
vi.mock("../../components/badges/OfflineBadge", () => ({ OfflineBadge: () => null }));
vi.mock("../../music/queries/songs", () => ({
  useAlbumQuery: () => ({
    data: { title: "album title", artist_name: "artist" },
    isError: false,
    isPending: false,
  }),
}));
vi.mock("../../components/text/MarqueeText", () => ({
  MarqueeText: (props: { text: string }) => <span>{props.text}</span>,
}));

const disposers: (() => void)[] = [];
afterEach(() => disposers.splice(0).forEach((dispose) => dispose()));

function card(counts: Pick<VideoSeries, "season_count" | "episode_count">, description?: string) {
  const host = document.createElement("div");
  disposers.push(
    render(
      () => (
        <VideoSeriesCard
          series={{
            id: "series",
            title: "series title",
            description,
            created_at: 0,
            updated_at: 0,
            is_offline: false,
            ...counts,
          }}
        />
      ),
      host
    )
  );
  return host;
}

describe("video tile metadata", () => {
  it.each([
    [1, 1, "series · 1 sn · 1 ep"],
    [2, 12, "series · 2 sns · 12 eps"],
    [0, 0, "series · 0 sns · 0 eps"],
  ] as const)("shows kind and accurate child counts", (seasons, episodes, label) => {
    expect(card({ season_count: seasons, episode_count: episodes }).textContent).toContain(label);
  });

  describe("album video tiles", () => {
    it.each([
      ["music_video", "music videos"],
      ["karaoke", "karaoke videos"],
    ] as const)("labels %s specifically and preserves album navigation", (content_type, label) => {
      const host = document.createElement("div");
      document.body.append(host);
      disposers.push(() => host.remove());
      const onClick = vi.fn();
      disposers.push(
        render(
          () => (
            <VideoAlbumItem
              albumId="album"
              video={{
                id: "video",
                title: "video title",
                content_type,
                media_blob_id: "video",
                created_at: 0,
                updated_at: 0,
                added_at: 0,
                is_offline: false,
                source_type: "remote",
              }}
              onClick={onClick}
            />
          ),
          host
        )
      );
      expect([...host.querySelectorAll("span")].map((span) => span.textContent)).toEqual([
        "album title",
        "artist",
        label,
      ]);
      host.querySelector("button")!.click();
      expect(onClick).toHaveBeenCalledWith("album");
    });
  });

  it("does not invent zero counts when an older peer omits them", () => {
    const host = card({});
    expect(host.textContent).toBe("series titleseries");
  });

  it("shows the description directly after the title and before counts", () => {
    const host = card({ season_count: 2, episode_count: 12 }, "series description");
    expect([...host.querySelectorAll("span")].map((span) => span.textContent)).toEqual([
      "series title",
      "series description",
      "series · 2 sns · 12 eps",
    ]);
  });
});
