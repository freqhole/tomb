import type { AddFriendState, AddFriendViewModel, PersonView } from "../../panel/view-models/add-friend.js";

export const storyPeople = {
  nancy: { id: "nancy", name: "nancy", initials: "N", tone: "pink", description: "happy to connect" },
  sluggo: { id: "sluggo", name: "sluggo", initials: "S", tone: "violet", description: "music and good company" },
  fritzi: { id: "fritzi", name: "fritzi", initials: "F", tone: "blue", description: "a friend of a friend" },
  rollo: { id: "rollo", name: "rollo", initials: "R", tone: "green", description: "here for a chat" },
  butch: { id: "butch", name: "butch", initials: "B", tone: "orange", description: "shared profile" },
  irma: { id: "irma", name: "irma", initials: "I", tone: "yellow", description: "community organizer" },
  oona: { id: "oona", name: "oona goosepimple", initials: "OG", tone: "teal", description: "pleased to meet you" },
  phil: { id: "phil", name: "phil fumble", initials: "PF", tone: "rose", description: "sometimes offline" },
  agnes: { id: "agnes", name: "agnes", initials: "A", tone: "blue", description: "keeps odd hours" },
} satisfies Record<string, PersonView>;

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
    feedback: {
      time: { label: "dec 20 at 10:15 am UTC", dateTime: "2026-12-20T10:15:00Z" },
      nextActions: [{ id: "view-friend", label: "view friend" }],
    },
  },
  declined: {
    state: "declined", tab: "link", person: storyPeople.sluggo,
    introduction: "", peerId: "",
    status: "declined", detail: "the request was declined.",
    feedback: {
      time: { label: "dec 20 at 10:20 am UTC", dateTime: "2026-12-20T10:20:00Z" },
      nextActions: [{ id: "dismiss", label: "dismiss" }],
    },
  },
  expired: {
    state: "expired", tab: "link", person: storyPeople.sluggo,
    introduction: "", peerId: "",
    status: "expired", detail: "the request expired before a response.",
    feedback: {
      time: { label: "dec 20 at 10:25 am UTC", dateTime: "2026-12-20T10:25:00Z" },
      nextActions: [{ id: "start-new-request", label: "start a new request" }],
    },
  },
  "queued offline": {
    state: "queued offline", tab: "link", person: storyPeople.sluggo,
    introduction: "", peerId: "",
    status: "queued offline", detail: "the request is waiting for a connection.",
    feedback: {
      time: { label: "dec 20 at 10:30 am UTC", dateTime: "2026-12-20T10:30:00Z" },
      nextActions: [{ id: "retry", label: "retry" }, { id: "cancel-request", label: "cancel request" }],
    },
  },
} satisfies { [State in AddFriendState]: AddFriendViewModel & { state: State } };

export const addFriendStage = {
  nancy: { ...addFriendStateFixtures.composing, introduction: "hi sluggo, let's connect!" },
  sluggo: {
    ...addFriendStateFixtures.pending,
    tab: "id", person: storyPeople.nancy,
    introduction: "hello nancy!", peerId: storyPeople.nancy.id,
  },
  fritzi: { ...addFriendStateFixtures["queued offline"], tab: "nearby", person: storyPeople.nancy },
} satisfies Record<string, AddFriendViewModel>;
