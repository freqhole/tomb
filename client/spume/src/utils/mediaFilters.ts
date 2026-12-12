import type { StatusFilter, StatusFilterOption } from "../app/services/pageInfo";

export interface MediaFilters {
  beloved?: boolean;
  top_rated?: boolean;
}

export const mediaFilterOptions: StatusFilterOption[] = [
  { value: "beloved", label: "beloved" },
  { value: "top_rated", label: "top rated" },
];

export function getMediaFilters(filters: StatusFilter[]): MediaFilters {
  const beloved = filters.find((filter) => filter.value === "beloved");
  const topRated = filters.find((filter) => filter.value === "top_rated");
  return {
    beloved: beloved ? beloved.mode === "include" : undefined,
    top_rated: topRated ? topRated.mode === "include" : undefined,
  };
}
