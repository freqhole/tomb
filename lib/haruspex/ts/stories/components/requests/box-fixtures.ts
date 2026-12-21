import type {
  RequestBoxOutboxGroupView,
  RequestItemView,
} from "@freqhole/haruspex/solid/ui";
import { people } from "../../_data/cast";

const tile = (person: RequestItemView["person"]) => ({ initials: person.initials, tone: person.tone });

export const requestItems = {
  incomingPending: {
    id: "in-sluggo", direction: "incoming", message: "found you at the record swap, let's connect",
    tile: tile(people.sluggo), person: people.sluggo, ageLabel: "2d ago", at: "2026-12-18T15:20:00Z", status: "pending",
  },
  incomingRelayed: {
    id: "in-butch", direction: "incoming", message: "irma said you run the tape library",
    tile: tile(people.butch), person: people.butch, ageLabel: "107d ago", at: "2026-09-04T09:00:00Z", relayed: true, status: "pending",
  },
  outgoingSending: {
    id: "out-rollo", direction: "outgoing", tile: tile(people.rollo), person: people.rollo,
    ageLabel: "just now", at: "2026-12-20T20:20:00Z", status: "sending",
  },
  outgoingWaitingIrma: {
    id: "out-irma", direction: "outgoing", message: "from the record club meeting",
    tile: tile(people.irma), person: people.irma, ageLabel: "3d ago", at: "2026-12-17T18:00:00Z", status: "waiting",
  },
  outgoingWaitingOona: {
    id: "out-oona", direction: "outgoing", title: "join request", message: "asking to join the hub",
    tile: tile(people.oona), person: people.oona, ageLabel: "5d ago", at: "2026-12-15T12:00:00Z", status: "waiting",
  },
  outgoingExpired: {
    id: "out-fritzi", direction: "outgoing", tile: tile(people.fritzi), person: people.fritzi,
    ageLabel: "106d ago", at: "2026-09-05T10:00:00Z", status: "expired",
  },
  outgoingExpiredOld: {
    id: "out-phil", direction: "outgoing", tile: tile(people.phil), person: people.phil,
    ageLabel: "128d ago", at: "2026-08-14T10:00:00Z", status: "expired",
  },
  outgoingFailed: {
    id: "out-phil-failed", direction: "outgoing", tile: tile(people.phil), person: people.phil,
    ageLabel: "1h ago", at: "2026-12-20T19:30:00Z", status: "failed",
  },
  accepted: {
    id: "out-sluggo", direction: "outgoing", tile: tile(people.sluggo), person: people.sluggo,
    ageLabel: "12d ago", at: "2026-12-08T11:00:00Z", status: "accepted",
  },
  declined: {
    id: "in-oona", direction: "incoming", tile: tile(people.oona), person: people.oona,
    ageLabel: "20d ago", at: "2026-11-30T08:00:00Z", status: "declined",
  },
} satisfies Record<string, RequestItemView>;

export const inboxMixed: readonly RequestItemView[] = [requestItems.incomingPending, requestItems.incomingRelayed, requestItems.declined];

export const outboxGrouped: readonly RequestBoxOutboxGroupView[] = [
  { id: "waiting", label: "request received, waiting for a response", items: [requestItems.outgoingWaitingIrma, requestItems.outgoingWaitingOona] },
  { id: "expired", label: "expired", items: [requestItems.outgoingExpiredOld] },
];
