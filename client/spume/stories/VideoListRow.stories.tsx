import { MemoryRouter } from "@solidjs/router";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect } from "storybook/test";
import { VideoListRow } from "../src/video/components/VideoListRow";
import { generateBulkVideos } from "./mockData";

const queryClient = new QueryClient({ defaultOptions: { queries: { enabled: false } } });
const [video] = generateBulkVideos(1);

const meta = {
  title: "Components/Video/VideoListRow",
  component: VideoListRow,
} satisfies Meta<typeof VideoListRow>;

export default meta;
type Story = StoryObj<typeof meta>;

export const PlayCounts: Story = {
  args: { video, onPlay: () => {} },
  render: () => (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter
        root={() => (
          <div class="@container space-y-4" style={{ "max-width": "320px" }}>
            {[
              "short title",
              "a long title that needs to wrap on a narrow screen",
              "anextremelylongunbrokentitlethatneedstostayinsidetherow",
            ].map((title) => (
              <div data-title-group>
                {[0, 1, 123456789].map((playCount) => (
                  <div data-play-count={playCount}>
                    <VideoListRow
                      video={{ ...video, title, content_type: "music_video", play_count: playCount }}
                      onPlay={() => {}}
                      showContentType
                      onFavoriteToggle={() => {}}
                      onRatingChange={() => {}}
                    />
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}
      />
    </QueryClientProvider>
  ),
  play: async ({ canvasElement }) => {
    for (const group of canvasElement.querySelectorAll("[data-title-group]")) {
      if (group.getBoundingClientRect().width >= 480) continue;
      const rows = [...group.querySelectorAll<HTMLElement>("[data-play-count]")];
      const firstTitle = rows[0].querySelector<HTMLElement>(".line-clamp-2")!;
      for (const row of rows) {
        const title = row.querySelector<HTMLElement>(".line-clamp-2")!;
        expect(row.getBoundingClientRect().height).toBe(rows[0].getBoundingClientRect().height);
        expect(title.getBoundingClientRect().width).toBe(firstTitle.getBoundingClientRect().width);
        expect(title.getBoundingClientRect().width).toBeGreaterThanOrEqual(40);
        const content = row.querySelector<HTMLElement>(".relative.z-10")!;
        expect(content.scrollWidth).toBeLessThanOrEqual(content.clientWidth);
      }
      const count = rows[1].querySelector<HTMLElement>('[title="1 plays"]')!;
      expect(count.getBoundingClientRect().width).toBe(32);
    }
  },
};
