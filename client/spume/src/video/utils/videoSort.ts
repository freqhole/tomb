export const videoSortFields = [
  { value: "added_at", label: "added" },
  { value: "title", label: "title" },
  { value: "content_type", label: "kind" },
  { value: "series", label: "series title" },
  { value: "release_date", label: "released" },
  { value: "taxons", label: "taxons" },
  { value: "tags", label: "tags" },
  { value: "duration", label: "duration" },
  { value: "play_count", label: "plays" },
  { value: "rating", label: "rating" },
  { value: "favorite", label: "favorite" },
] as const;

export type VideoSortField = (typeof videoSortFields)[number]["value"];
