// storybook story for AlbumSection component
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { AlbumSection } from "../src/components/albums/AlbumSection";
import { generateBulkSongs } from "./mockData";

const meta = {
  title: "Components/Albums/AlbumSection",
  component: AlbumSection,
  tags: ["autodocs"],
  argTypes: {
    albumTitle: { control: "text" },
    year: { control: "number" },
    playingSongId: { control: "text" },
  },
} satisfies Meta<typeof AlbumSection>;

export default meta;
type Story = StoryObj<typeof meta>;

const [songFixture] = generateBulkSongs(1);
const mockSongs = [
  {
    id: "1",
    title: "speak to me",
    track_number: 1,
    disc_number: 1,
    duration_seconds: 90,
  },
  {
    id: "2",
    title: "breathe (in the air)",
    track_number: 2,
    disc_number: 1,
    duration_seconds: 163,
  },
  {
    id: "3",
    title: "on the run",
    track_number: 3,
    disc_number: 1,
    duration_seconds: 216,
  },
  {
    id: "4",
    title: "time",
    track_number: 4,
    disc_number: 1,
    duration_seconds: 413,
  },
  {
    id: "5",
    title: "the great gig in the sky",
    track_number: 5,
    disc_number: 1,
    duration_seconds: 284,
  },
].map((song) => ({ ...songFixture, ...song, sha256: song.id }));

const multiDiscSongs = [
  {
    id: "1",
    title: "shine on you crazy diamond (parts i-v)",
    track_number: 1,
    disc_number: 1,
    duration_seconds: 810,
  },
  {
    id: "2",
    title: "welcome to the machine",
    track_number: 2,
    disc_number: 1,
    duration_seconds: 456,
  },
  {
    id: "3",
    title: "have a cigar",
    track_number: 3,
    disc_number: 1,
    duration_seconds: 312,
  },
  {
    id: "4",
    title: "wish you were here",
    track_number: 1,
    disc_number: 2,
    duration_seconds: 334,
  },
  {
    id: "5",
    title: "shine on you crazy diamond (parts vi-ix)",
    track_number: 2,
    disc_number: 2,
    duration_seconds: 750,
  },
].map((song) => ({ ...songFixture, ...song, sha256: song.id }));

export const Default: Story = {
  args: {
    albumId: "album-1",
    albumTitle: "the dark side of the moon",
    year: 1973,
    songs: mockSongs,
  },
};

export const WithPlayingSong: Story = {
  args: {
    albumId: "album-1",
    albumTitle: "the dark side of the moon",
    year: 1973,
    songs: mockSongs,
    playingSongId: "4",
  },
};

export const MultiDisc: Story = {
  args: {
    albumId: "album-2",
    albumTitle: "wish you were here",
    year: 1975,
    songs: multiDiscSongs,
  },
};

export const NoYear: Story = {
  args: {
    albumId: "album-3",
    albumTitle: "unknown album",
    songs: mockSongs.slice(0, 3),
  },
};

export const SingleSong: Story = {
  args: {
    albumId: "album-4",
    albumTitle: "single release",
    year: 2024,
    songs: [
      {
        ...mockSongs[0],
        title: "the only song",
        duration_seconds: 245,
      },
    ],
  },
};

export const LongAlbumTitle: Story = {
  args: {
    albumId: "album-5",
    albumTitle:
      "a very long album title that should truncate nicely in the interface",
    year: 2020,
    songs: mockSongs,
  },
};
