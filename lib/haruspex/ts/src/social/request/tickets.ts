// seal ticket bundles on friend messages (plan 2.3, contracts 3.4): which tickets ride inline
// within a carrier's cap, and the carrier check on receipt. the bundles stay opaque json here
// (only the seal manager parses a ticket). the twin of rust `social/request/tickets.rs`, pinned
// to it by fixtures/protocol/seal-tickets/messages.json.

/**
 * the bytes the inline `tickets` of a friend request or accept may take: the friend relay kinds'
 * payload cap, so what rides directly can also ride a relay.
 */
export const FRIEND_TICKETS_MAX_BYTES = 16 * 1024;
/** the bundles one carrier may hold; more are refused as malformed. */
export const MAX_TICKET_BUNDLES = 16;

const TICKET_BUNDLE_VERSION = 1;

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ticketsOf(bundle: unknown): readonly unknown[] | undefined {
  return isObject(bundle) && Array.isArray(bundle.tickets) ? bundle.tickets : undefined;
}

function suiteOf(ticket: unknown): string | undefined {
  return isObject(ticket) && typeof ticket.suite === "string" ? ticket.suite : undefined;
}

function isLastResort(ticket: unknown): boolean {
  return isObject(ticket) && ticket.kind === "last_resort";
}

function serializedLength(bundles: readonly unknown[]): number {
  return new TextEncoder().encode(JSON.stringify(bundles)).length;
}

/**
 * the tickets of `bundles` that fit in `room` bytes of serialized json, in priority order: the
 * current suite first (when given), then the other suites in order of first appearance; within
 * a suite one ticket per device before any device gets a second, normal tickets before the last
 * resort. a bundle with no ticket inlined is left out, the rest follows by the direct exchange.
 */
export function inlineTickets(bundles: readonly unknown[], currentSuite: string | null, room: number): Json[] {
  const carried = bundles
    .flatMap((bundle) => {
      const tickets = ticketsOf(bundle);
      return tickets === undefined ? [] : [{ bundle: bundle as Json, tickets }];
    })
    .slice(0, MAX_TICKET_BUNDLES);
  const suites: string[] = currentSuite === null ? [] : [currentSuite];
  for (const ticket of carried.flatMap(({ tickets }) => tickets)) {
    const suite = suiteOf(ticket);
    if (suite !== undefined && !suites.includes(suite)) suites.push(suite);
  }
  const chosen: unknown[][] = carried.map(() => []);
  const output = (): Json[] =>
    carried.flatMap(({ bundle }, index) =>
      chosen[index]!.length === 0 ? [] : [{ ...bundle, tickets: [...chosen[index]!] }],
    );
  for (const suite of suites) {
    // a stable sort, as rust's sort_by_key: normal tickets keep their order ahead of the last resort.
    const queues = carried.map(({ tickets }) =>
      tickets
        .filter((ticket) => suiteOf(ticket) === suite)
        .map((ticket, order) => ({ ticket, order }))
        .sort((a, b) => Number(isLastResort(a.ticket)) - Number(isLastResort(b.ticket)) || a.order - b.order)
        .map(({ ticket }) => ticket),
    );
    const rounds = Math.max(0, ...queues.map((queue) => queue.length));
    for (let round = 0; round < rounds; round++) {
      queues.forEach((queue, index) => {
        if (round >= queue.length) return;
        chosen[index]!.push(queue[round]);
        if (serializedLength(output()) > room) chosen[index]!.pop();
      });
    }
  }
  return output();
}

/** the number of tickets in `bundles`. */
export function ticketCount(bundles: readonly unknown[]): number {
  return bundles.reduce<number>((count, bundle) => count + (ticketsOf(bundle)?.length ?? 0), 0);
}

export type TicketRefusalReason = "malformed" | "wrong_identity" | "device_not_proven";

export interface TicketRefusal {
  readonly index: number;
  readonly device?: string;
  readonly reason: TicketRefusalReason;
}

export interface CheckedTickets {
  /**
   * the bundles to hand to the seal manager's `on_tickets`, which checks each ticket's credential
   * (a swapped ticket is `not_allowed`, altered bytes `tampered` or `bad_credential`).
   */
  readonly accepted: unknown[];
  readonly refused: TicketRefusal[];
}

function wellFormed(bundle: unknown): string | undefined {
  if (!isObject(bundle) || bundle.v !== TICKET_BUNDLE_VERSION) return undefined;
  if (typeof bundle.identity !== "string" || typeof bundle.device !== "string") return undefined;
  if (!Array.isArray(bundle.tickets)) return undefined;
  const ticketsOk = bundle.tickets.every(
    (ticket) =>
      suiteOf(ticket) !== undefined &&
      isObject(ticket) &&
      typeof ticket.bytes === "string" &&
      (ticket.kind === "normal" || ticket.kind === "last_resort"),
  );
  return ticketsOk ? bundle.device : undefined;
}

/**
 * the carrier check of a friend message's `tickets` on receipt: each bundle must be well formed,
 * claim the sender's identity, and name a device in the sender's proven device set (the
 * statement's authority chain proves it). the per-ticket credential check is the manager's.
 */
export function checkTicketBundles(
  tickets: unknown,
  sender: string,
  provenDevices: readonly string[],
): CheckedTickets {
  const checked: CheckedTickets = { accepted: [], refused: [] };
  if (tickets === undefined || tickets === null) return checked;
  if (!Array.isArray(tickets)) {
    checked.refused.push({ index: 0, reason: "malformed" });
    return checked;
  }
  tickets.forEach((bundle: unknown, index) => {
    const device = index < MAX_TICKET_BUNDLES ? wellFormed(bundle) : undefined;
    let reason: TicketRefusalReason | undefined;
    if (device === undefined) reason = "malformed";
    else if ((bundle as Json).identity !== sender) reason = "wrong_identity";
    else if (!provenDevices.includes(device)) reason = "device_not_proven";
    if (reason === undefined) checked.accepted.push(bundle);
    else checked.refused.push(device === undefined ? { index, reason } : { index, device, reason });
  });
  return checked;
}
