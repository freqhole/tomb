// storybook story for SongRow component
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect } from "storybook/test";
import { SongRow, trackNumberColumnStyle } from "../src/components/songs/SongRow";

const meta = {
  title: "Components/Songs/SongRow",
  component: SongRow,
  tags: ["autodocs"],
  argTypes: {
    title: { control: "text" },
    trackNumber: { control: "text" },
    duration: { control: "text" },
    isSelected: { control: "boolean" },
    isPlaying: { control: "boolean" },
    showPlayOnHover: { control: "boolean" },
  },
} satisfies Meta<typeof SongRow>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: {
    title: "bohemian rhapsody",
    trackNumber: "1",
    duration: "5:55",
  },
};

export const WithDiscNumber: Story = {
  args: {
    title: "in the court of the crimson king",
    trackNumber: "2-3",
    duration: "9:23",
  },
};

export const TrackNumbers: Story = {
  args: { title: "song", duration: "4:15" },
  render: () => (
    <div>
      <div data-track-list style={trackNumberColumnStyle(["1", "2-12", "12-123"])}>
        {["1", "2-12", "12-123"].map((trackNumber) => (
          <SongRow title="song" trackNumber={trackNumber} duration="4:15" showPlayOnHover />
        ))}
      </div>
      <div data-standalone>
        <SongRow title="standalone" trackNumber="2-12" duration="4:15" showPlayOnHover />
      </div>
      <div data-capped style={{ width: "240px" }}>
        <SongRow title="song" trackNumber="123456789-123456789" duration="4:15" showPlayOnHover />
      </div>
    </div>
  ),
  play: async ({ canvasElement }) => {
    const cells = [
      ...canvasElement.querySelectorAll<HTMLElement>(
        '[data-track-list] [title="1"], [data-track-list] [title="2-12"], [data-track-list] [title="12-123"]'
      ),
    ];
    expect(cells).toHaveLength(3);
    for (const cell of cells) {
      expect(cell.scrollWidth).toBeLessThanOrEqual(cell.clientWidth);
      expect(cell.getBoundingClientRect().height).toBe(
        cells[0].getBoundingClientRect().height
      );
      expect(cell.getBoundingClientRect().width).toBe(
        cells[0].getBoundingClientRect().width
      );
    }
    const standalone = canvasElement.querySelector<HTMLElement>('[data-standalone] [title="2-12"]')!;
    expect(standalone.scrollWidth).toBeLessThanOrEqual(standalone.clientWidth);
    const capped = canvasElement.querySelector<HTMLElement>('[data-capped] [title="123456789-123456789"]')!;
    expect(capped.scrollWidth).toBeGreaterThan(capped.clientWidth);
    expect(capped.getBoundingClientRect().width).toBeLessThanOrEqual(96);
  },
};

export const Selected: Story = {
  args: {
    title: "stairway to heaven",
    trackNumber: "4",
    duration: "8:02",
    isSelected: true,
  },
};

export const Playing: Story = {
  args: {
    title: "comfortably numb",
    trackNumber: "6",
    duration: "6:23",
    isPlaying: true,
  },
};

export const WithPlayOnHover: Story = {
  args: {
    title: "shine on you crazy diamond",
    trackNumber: "1",
    duration: "13:31",
    showPlayOnHover: true,
  },
};

export const LongTitle: Story = {
  args: {
    title: "the greatest adventure is what lies ahead (from the hobbit)",
    trackNumber: "12",
    duration: "4:15",
  },
};

export const NoTrackNumber: Story = {
  args: {
    title: "untitled track",
    duration: "2:34",
  },
};

export const PlayCounts: Story = {
  args: { title: "song", duration: "4:15" },
  render: () => (
    <div class="space-y-4">
      {[
        "short title",
        "a long title that needs to wrap on a narrow screen",
        "anextremelylongunbrokentitlethatneedstostayinsidetherow",
      ].map((title) => (
        <div data-title-group>
          {[0, 1, 123456789].map((playCount) => (
            <div data-play-count={playCount}>
              <SongRow
                title={title}
                trackNumber="12"
                duration="4:15"
                playCount={playCount}
                isFavorite={false}
                songId="song"
              />
            </div>
          ))}
        </div>
      ))}
    </div>
  ),
  play: async ({ canvasElement }) => {
    if (window.innerWidth >= 801) return;
    for (const group of canvasElement.querySelectorAll("[data-title-group]")) {
      const rows = [...group.querySelectorAll<HTMLElement>("[data-play-count]")];
      const firstTitle = rows[0].querySelector<HTMLElement>(".line-clamp-2")!;
      for (const row of rows) {
        const title = row.querySelector<HTMLElement>(".line-clamp-2")!;
        expect(row.getBoundingClientRect().height).toBe(rows[0].getBoundingClientRect().height);
        expect(title.getBoundingClientRect().width).toBe(firstTitle.getBoundingClientRect().width);
        expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
      }
      const count = rows[1].querySelector<HTMLElement>('[title="1 plays"]')!;
      expect(count.getBoundingClientRect().height).toBe(24);
      expect(count.getBoundingClientRect().top).toBe(
        rows[1].querySelector<HTMLElement>(".line-clamp-2")!.getBoundingClientRect().top
      );
    }
  },
};
