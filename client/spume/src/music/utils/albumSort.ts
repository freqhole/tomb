export const albumSortFields = [
  { value: "added_at", label: "added" },
  { value: "title", label: "title" },
  { value: "artist", label: "artist" },
  { value: "year", label: "released" },
  { value: "song_count", label: "songs" },
  { value: "genres", label: "genres" },
  { value: "folksonomy", label: "folksonomy" },
  { value: "mb_lookup_status", label: "enrichment" },
  { value: "mb_lookup_at", label: "last lookup" },
] as const;

export type AlbumSortField = (typeof albumSortFields)[number]["value"];
