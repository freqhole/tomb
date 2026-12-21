import type { FriendDetailTranslate, FriendRowTranslate, PersonView } from "@freqhole/haruspex/solid/ui";
import { panelFriends, people, type CastName } from "../../_data/cast";

const rowCopy = {
  relayed: "relayed",
  hub: "hub",
  "open-details": "open details",
} satisfies Record<Parameters<FriendRowTranslate>[0], string>;

const detailCopy = {
  back: "friends",
  alias: "alias",
  "no-alias": "no alias set",
  "edit-alias": "edit",
  save: "save",
  cancel: "cancel",
  "peer-id": "peer id",
  "copy-id": "copy",
  copied: "copied",
  groups: "group",
  "no-group": "none",
  "new-group": "new",
  remove: "remove friend",
  "remove-confirm-title": "remove this friend?",
  "remove-confirm-detail": "they will no longer see your presence or reach you directly. you can add them again later.",
  "remove-confirm": "yes, remove",
  removing: "removing",
} satisfies Record<Parameters<FriendDetailTranslate>[0], string>;

export const translateFriendRow: FriendRowTranslate = key => rowCopy[key];
export const translateFriendDetail: FriendDetailTranslate = key => detailCopy[key];

export type FriendName = Exclude<CastName, "nancy">;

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
