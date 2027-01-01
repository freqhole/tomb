import type { PersonView } from "@freqhole/haruspex/solid/ui";
import { panelFriends, panelTags, people, type CastName } from "../../_data/cast";

export type FriendName = Exclude<CastName, "nancy">;

export const tagArgs = (tags: readonly string[] = []) => ({ tags, availableTags: panelTags.filter(tag => !tags.includes(tag)) });

export function friendRowArgs(name: FriendName) {
  const friend = panelFriends[name];
  const person: PersonView = people[name];
  return {
    person,
    presence: friend.presence,
    alias: friend.alias,
    marker: friend.hub ? "hub" as const : friend.relayed ? "relayed" as const : undefined,
  };
}
