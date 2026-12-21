import type {
  RequestBoxHeaderTranslate,
  RequestBoxOutboxGroupView,
  RequestBoxTranslate,
  RequestItemTranslate,
  RequestItemView,
} from "@freqhole/haruspex/solid/ui";
import { people } from "../../_data/cast";

const headerCopy = {
  boxes: "request boxes",
  inbox: "inbox",
  outbox: "outbox",
  "show-resolved": "show resolved",
  "hide-resolved": "hide resolved",
  "clear-all": "clear all",
} satisfies Record<Parameters<RequestBoxHeaderTranslate>[0], string>;

const itemCopy = {
  from: "from:",
  to: "to:",
  relayed: "relayed",
  accept: "accept",
  decline: "decline",
  resend: "resend",
  dismiss: "dismiss",
  pending: "pending",
  sending: "sending",
  waiting: "waiting for a response",
  expired: "expired",
  failed: "could not deliver",
  accepted: "accepted",
  declined: "declined",
} satisfies Record<Parameters<RequestItemTranslate>[0], string>;

const boxCopy = {
  ...headerCopy,
  ...itemCopy,
  "empty-inbox": "no requests waiting for you",
  "empty-outbox": "you have not sent any requests",
} satisfies Record<Parameters<RequestBoxTranslate>[0], string>;

export const translateHeader: RequestBoxHeaderTranslate = key => headerCopy[key];
export const translateItem: RequestItemTranslate = key => itemCopy[key];
export const translateBox: RequestBoxTranslate = key => boxCopy[key];

const tile = (person: RequestItemView["person"]) => ({ initials: person.initials, tone: person.tone });

export const requestItems = {
  incomingPending: {
    id: "in-sluggo", direction: "incoming", title: "friend request", message: "found you at the record swap, let's connect",
    tile: tile(people.sluggo), person: people.sluggo, ageLabel: "2d ago", at: "2026-12-18T15:20:00Z", status: "pending",
  },
  incomingRelayed: {
    id: "in-butch", direction: "incoming", title: "friend request", message: "irma said you run the tape library",
    tile: tile(people.butch), person: people.butch, ageLabel: "107d ago", at: "2026-09-04T09:00:00Z", relayed: true, status: "pending",
  },
  outgoingSending: {
    id: "out-rollo", direction: "outgoing", title: "friend request", tile: tile(people.rollo), person: people.rollo,
    ageLabel: "just now", at: "2026-12-20T20:20:00Z", status: "sending",
  },
  outgoingWaitingIrma: {
    id: "out-irma", direction: "outgoing", title: "friend request", message: "from the record club meeting",
    tile: tile(people.irma), person: people.irma, ageLabel: "3d ago", at: "2026-12-17T18:00:00Z", status: "waiting",
  },
  outgoingWaitingOona: {
    id: "out-oona", direction: "outgoing", title: "join request", message: "asking to join the hub",
    tile: tile(people.oona), person: people.oona, ageLabel: "5d ago", at: "2026-12-15T12:00:00Z", status: "waiting",
  },
  outgoingExpired: {
    id: "out-fritzi", direction: "outgoing", title: "friend request", tile: tile(people.fritzi), person: people.fritzi,
    ageLabel: "106d ago", at: "2026-09-05T10:00:00Z", status: "expired",
  },
  outgoingExpiredOld: {
    id: "out-phil", direction: "outgoing", title: "friend request", tile: tile(people.phil), person: people.phil,
    ageLabel: "128d ago", at: "2026-08-14T10:00:00Z", status: "expired",
  },
  outgoingFailed: {
    id: "out-phil-failed", direction: "outgoing", title: "friend request", tile: tile(people.phil), person: people.phil,
    ageLabel: "1h ago", at: "2026-12-20T19:30:00Z", status: "failed",
  },
  accepted: {
    id: "out-sluggo", direction: "outgoing", title: "friend request", tile: tile(people.sluggo), person: people.sluggo,
    ageLabel: "12d ago", at: "2026-12-08T11:00:00Z", status: "accepted",
  },
  declined: {
    id: "in-oona", direction: "incoming", title: "friend request", tile: tile(people.oona), person: people.oona,
    ageLabel: "20d ago", at: "2026-11-30T08:00:00Z", status: "declined",
  },
} satisfies Record<string, RequestItemView>;

export const inboxMixed: readonly RequestItemView[] = [requestItems.incomingPending, requestItems.incomingRelayed, requestItems.declined];

export const outboxGrouped: readonly RequestBoxOutboxGroupView[] = [
  { id: "waiting", label: "request received, waiting for a response", items: [requestItems.outgoingWaitingIrma, requestItems.outgoingWaitingOona] },
  { id: "expired", label: "expired", items: [requestItems.outgoingExpiredOld] },
];
