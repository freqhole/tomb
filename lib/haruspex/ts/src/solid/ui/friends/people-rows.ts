import type { JSX } from "solid-js";
import type { FriendView } from "../../../panel/view-models/friend-list.js";
import type { GroupListItem } from "../groups/group-access.jsx";

export interface PeopleRowMetadata {
  preview?: string;
  time?: JSX.Element;
  badge?: JSX.Element;
}

export interface PeopleRowPresentation {
  activity(kind: "direct" | "group", id: string): number | undefined;
  metadata(kind: "direct" | "group", id: string): PeopleRowMetadata | undefined;
}

export interface PeopleRows extends PeopleRowPresentation {
  openFriend(
    friend: () => FriendView | undefined,
    openProfile: () => void,
    groups: () => readonly string[] | undefined,
  ): void;
  openGroup(group: GroupListItem, openDetail: () => void): void;
  closeThread?(): void;
}

export function newestActivity(first?: number, second?: number) {
  return (second ?? -Infinity) - (first ?? -Infinity) || 0;
}
