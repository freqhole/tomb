import type { PersonView } from "../panel/view-models/add-friend.js";
import type { FriendListViewModel } from "../panel/view-models/friend-list.js";
import type { FriendRequestListViewModel } from "../panel/view-models/friend-requests.js";

const people = {
  nancy: { id: "nancy", name: "nancy", initials: "N", tone: "pink", description: "happy to connect" },
  sluggo: { id: "sluggo", name: "sluggo", initials: "S", tone: "violet", description: "music and good company" },
  fritzi: { id: "fritzi", name: "fritzi", initials: "F", tone: "blue", description: "a friend of a friend" },
  rollo: { id: "rollo", name: "rollo", initials: "R", tone: "green", description: "here for a chat" },
} satisfies Record<string, PersonView>;

export const friendRequestsStage = {
  nancy: {
    pendingCount: 1,
    incoming: [{
      id: "sluggo-to-nancy",
      direction: "incoming",
      status: "pending",
      person: people.sluggo,
      introduction: "hi nancy, fritzi thought we might get along.",
      mutualFriends: ["fritzi", "rollo"],
    }],
    outgoing: [],
  },
  sluggo: {
    pendingCount: 0,
    incoming: [],
    outgoing: [
      { id: "sluggo-to-nancy", direction: "outgoing", status: "pending", person: people.nancy },
      { id: "sluggo-to-fritzi", direction: "outgoing", status: "accepted", person: people.fritzi },
      { id: "sluggo-to-rollo", direction: "outgoing", status: "declined", person: people.rollo },
    ],
  },
  accepted: {
    pendingCount: 0,
    incoming: [{ id: "sluggo-to-nancy", direction: "incoming", status: "accepted", person: people.sluggo }],
    outgoing: [],
  },
} satisfies Record<string, FriendRequestListViewModel>;

export const friendListStage = {
  nancy: {
    groups: [
      { id: "online", heading: "online", friends: [{ person: people.sluggo, presence: "online" }] },
      { id: "nearby", heading: "nearby", friends: [{ person: people.fritzi, presence: "nearby" }] },
      { id: "offline", heading: "offline", friends: [{ person: people.rollo, presence: "offline", lastSeen: "yesterday", alias: "rollo next door", muted: true }] },
    ],
  },
  sluggo: {
    groups: [
      { id: "offline", heading: "offline", friends: [{ person: people.nancy, presence: "offline", lastSeen: "2 hours ago" }] },
    ],
  },
  fritzi: { groups: [] },
  accepted: {
    groups: [{ id: "online", heading: "online", friends: [{ person: people.sluggo, presence: "online" }] }],
  },
} satisfies Record<string, FriendListViewModel>;
