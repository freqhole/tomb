// @vitest-environment jsdom

import { createSignal, onCleanup, type JSX } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualVideoGrid } from "./VirtualVideoGrid";
import type { VideoSeries, VideoSummary } from "../../video/data/types";

const lifecycle = vi.hoisted(() => ({
  mounted: vi.fn(),
  disposed: vi.fn(),
}));

vi.mock("@tanstack/solid-virtual", () => ({
  createVirtualizer: (options: { count: number }) => ({
    getTotalSize: () => options.count * 240,
    getVirtualItems: () =>
      Array.from({ length: options.count }, (_, index) => ({
        key: index,
        index,
        start: index * 240,
        size: 240,
        end: (index + 1) * 240,
        lane: 0,
      })),
    measure: vi.fn(),
    measureElement: vi.fn(),
  }),
}));
vi.mock("../../utils/scrollRestore", () => ({
  useScrollRestore: () => ({ restoreScroll: vi.fn(), saveScroll: vi.fn() }),
}));
vi.mock("../../video/components/VideoCard", () => ({
  VideoCard: (props: { video: VideoSummary }) => {
    lifecycle.mounted(props.video.id);
    onCleanup(() => lifecycle.disposed(props.video.id));
    return <div data-card={props.video.id}>{props.video.title}</div>;
  },
}));
vi.mock("../../video/components/VideoSeriesCard", () => ({
  VideoSeriesCard: (props: { series: VideoSeries }) => {
    lifecycle.mounted(props.series.id);
    onCleanup(() => lifecycle.disposed(props.series.id));
    return <div data-card={props.series.id}>{props.series.title}</div>;
  },
}));
vi.mock("../../video/components/VideoAlbumItem", () => ({
  VideoAlbumItem: (props: { albumId: string }) => {
    lifecycle.mounted(props.albumId);
    onCleanup(() => lifecycle.disposed(props.albumId));
    return <div data-card={props.albumId} />;
  },
}));
vi.mock("../overlays/ContextMenu", () => ({
  ContextMenu: (props: { children: JSX.Element }) => props.children,
}));

const disposers: (() => void)[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    }
  );
  vi.stubGlobal("requestAnimationFrame", vi.fn());
});
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  vi.unstubAllGlobals();
});

function video(id: string, collection?: "series" | "album"): VideoSummary {
  return {
    id,
    title: id,
    content_type: collection === "album" ? "music_video" : "movie",
    series_id: collection === "series" ? "series" : undefined,
    album_id: collection === "album" ? "album" : undefined,
    media_blob_id: id,
    created_at: 0,
    updated_at: 0,
    added_at: 0,
    is_offline: false,
    source_type: "remote",
    remote_server_id: "remote",
  };
}

describe("video grid paging", () => {
  it.each([
    [undefined, 1],
    [undefined, 2],
    ["series", 2],
    ["album", 2],
  ] as const)(
    "keeps existing %s cards mounted when paging from %i items",
    (collection, initialCount) => {
      const firstPage = [video("first", collection), video("second")].slice(0, initialCount);
      const [videos, setVideos] = createSignal(firstPage);
      const host = document.createElement("div");
      disposers.push(
        render(
          () => (
            <VirtualVideoGrid
              videos={videos()}
              columns={2}
              groupCollections={collection !== undefined}
              series={[
                {
                  id: "series",
                  title: "series title",
                  remote_server_id: "remote",
                  created_at: 0,
                  updated_at: 0,
                  is_offline: false,
                },
              ]}
            />
          ),
          host
        )
      );
      const firstCard = host.querySelector("[data-card]");
      expect(lifecycle.mounted).toHaveBeenCalledTimes(initialCount);
      setVideos([...firstPage, video("third")]);
      expect(host.querySelectorAll("[data-card]")).toHaveLength(initialCount + 1);
      expect(host.querySelector("[data-card]")).toBe(firstCard);
      expect(lifecycle.mounted).toHaveBeenCalledTimes(initialCount + 1);
      expect(lifecycle.disposed).not.toHaveBeenCalled();
    }
  );

  it("replaces changed cards and disposes removed cards without losing their snapshots", () => {
    const [videos, setVideos] = createSignal([video("first"), video("second")]);
    const host = document.createElement("div");
    disposers.push(render(() => <VirtualVideoGrid videos={videos()} columns={2} />, host));
    setVideos([video("replacement")]);
    expect(host.querySelectorAll("[data-card]")).toHaveLength(1);
    expect(host.textContent).toBe("replacement");
    expect(lifecycle.disposed.mock.calls.map(([id]) => id)).toEqual(["first", "second"]);
    expect(lifecycle.mounted).toHaveBeenCalledTimes(3);
  });
});
