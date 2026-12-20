import type { AddFriendState, AddFriendViewModel, PersonView } from "../panel/view-models/add-friend.js";

export const storyPeople = {
  nancy: { id: "nancy", name: "nancy", initials: "N", tone: "pink", description: "happy to connect" },
  sluggo: { id: "sluggo", name: "sluggo", initials: "S", tone: "violet", description: "music and good company" },
  fritzi: { id: "fritzi", name: "fritzi", initials: "F", tone: "blue", description: "a friend of a friend" },
  rollo: { id: "rollo", name: "rollo", initials: "R", tone: "green", description: "here for a chat" },
  butch: { id: "butch", name: "butch", initials: "B", tone: "orange", description: "shared profile" },
  irma: { id: "irma", name: "irma", initials: "I", tone: "yellow", description: "community organizer" },
  oona: { id: "oona", name: "oona goosepimple", initials: "OG", tone: "teal", description: "pleased to meet you" },
  phil: { id: "phil", name: "phil fumble", initials: "PF", tone: "rose", description: "sometimes offline" },
} satisfies Record<string, PersonView>;

export const addFriendStage = {
  nancy: {
    state: "composing", tab: "link", person: storyPeople.sluggo,
    introduction: "hi sluggo, let's connect!", peerId: "",
    status: "composing", detail: "review what sluggo shared before sending.",
  },
  sluggo: {
    state: "pending", tab: "link", person: storyPeople.nancy,
    introduction: "hello nancy!", peerId: "",
    status: "pending", detail: "waiting for a response.",
  },
  fritzi: {
    state: "queued offline", tab: "nearby", person: storyPeople.nancy,
    introduction: "", peerId: "",
    status: "queued offline", detail: "the request is waiting for a connection.",
  },
} satisfies Record<string, AddFriendViewModel>;

export const addFriendStateFixtures = {
  composing: {
    state: "composing", tab: "link", person: storyPeople.sluggo,
    introduction: "", peerId: "",
    status: "composing", detail: "review what sluggo shared before sending.",
  },
  sending: {
    state: "sending", tab: "link", person: storyPeople.sluggo,
    introduction: "", peerId: "",
    status: "sending", detail: "sending your request.",
  },
  pending: {
    state: "pending", tab: "link", person: storyPeople.sluggo,
    introduction: "", peerId: "",
    status: "pending", detail: "waiting for a response.",
  },
  accepted: {
    state: "accepted", tab: "link", person: storyPeople.sluggo,
    introduction: "", peerId: "",
    status: "accepted", detail: "you are now friends.",
  },
  declined: {
    state: "declined", tab: "link", person: storyPeople.sluggo,
    introduction: "", peerId: "",
    status: "declined", detail: "the request was declined.",
  },
  expired: {
    state: "expired", tab: "link", person: storyPeople.sluggo,
    introduction: "", peerId: "",
    status: "expired", detail: "the request expired before a response.",
  },
  "queued offline": {
    state: "queued offline", tab: "link", person: storyPeople.sluggo,
    introduction: "", peerId: "",
    status: "queued offline", detail: "the request is waiting for a connection.",
  },
} satisfies { [State in AddFriendState]: AddFriendViewModel & { state: State } };
