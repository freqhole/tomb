import type { InboxEntry, InboxKind } from "../../../inbox/read-model/contracts.js";
import type { AppEntry, InboxItem } from "../../../inbox/model.js";
import type { SocialSnapshot } from "../../../social/core/contracts.js";
import { liveEdge } from "../../../social/friend/edge.js";
import { readGroupRecords } from "../../../social/group/records.js";
import { isKnownInboxKind } from "../../../panel/view-model.js";
import { parsePeerKey, type PeerKey } from "../../../identity/index.js";
import type { CoreContext } from "../context.js";
import type { OutboxItem } from "../../outbox.js";
import { personView, projectDevices } from "../../projections.js";
import { CHAT_OUTBOX } from "../chat/records.js";
import { APP_ADDED } from "../shares.js";
import { entry } from "./entry.js";

const acceptDecline = [
  { id: "accept", label: "inbox-action-accept", role: "primary" },
  { id: "decline", label: "inbox-action-decline", role: "secondary" },
] as const satisfies InboxEntry["actions"];
const openDismiss = [
  { id: "open", label: "inbox-open", role: "primary" },
  { id: "dismiss", label: "inbox-action-dismiss", role: "destructive" },
] as const satisfies InboxEntry["actions"];

function requests({ pendingRequests, outboundRequests }: SocialSnapshot, now: number) {
  return [
    ...pendingRequests.flatMap((request) => {
      if (request.deleted_at != null) return [];
      const { status, updated_at, received_at, expires_at, from } = request;
      const pending = status === "pending" && (expires_at == null || expires_at > now);
      const ignored = status === "ignored";
      if (!pending && !ignored && !["accepted", "accepted-pending-ack", "rejected", "expired", "pending"].includes(status)) return [];
      return [entry(request.id, {
        kind: "friend-request", createdAt: received_at, from: personView(from.key, from.card?.display_name),
        summary: { key: "inbox-summary-friend" },
        state: pending ? "unread" : ignored ? "ignored" : "resolved",
        ...(pending ? { actions: [...acceptDecline, { id: "ignore", label: "requests-action-ignore", role: "destructive" }] }
          : { resolution: { how: status === "pending" ? "expired" : status, at: updated_at } }),
      })];
    }),
    ...outboundRequests.flatMap((request) => {
      const { status, to, updated_at } = request;
      if (request.deleted_at != null || !["accepted", "accepted-pending-ack", "rejected"].includes(status)) return [];
      return [entry(request.id, {
        kind: "request-outcome", createdAt: updated_at, from: personView(to.key, to.card?.display_name),
        summary: { key: "inbox-notification-request-outcome" },
      })];
    }),
  ];
}

function item(row: InboxItem, snapshot: SocialSnapshot, apps: readonly AppEntry[]): InboxEntry {
  const added = row.kind === APP_ADDED;
  const kind: InboxKind = row.kind === "share" || row.kind === "group-invite" ? row.kind :
    added ? APP_ADDED : `app:${row.app}/${row.kind}`;
  const state = row.state === "new" ? "unread" : row.state === "seen" ? "read" :
    row.state === "dismissed" ? "dismissed" : "resolved";
  const from = personView(row.from, added ? friendName(snapshot, row.from) : undefined);
  return entry(row.id, {
    kind, app: row.app, from, createdAt: row.updated_at, state,
    ...(state === "resolved" || state === "dismissed" ? { resolution: { how: row.state, at: row.updated_at } } : {}),
    summary: kind === "share" ? { key: "inbox-summary-share", values: { title: row.summary.title } } :
      kind === "group-invite" ? { key: "inbox-summary-group" } :
      added ? { key: "inbox-notification-app-added", values: {
        name: from.name, app: apps.find(({ app }) => app === row.app)?.name ?? row.app,
      } } : { key: "inbox-notification-app" },
    actions: handledItem(state) && !(kind === "share" && state === "dismissed") ? [] : openDismiss.filter(({ id }) =>
      row.actions.includes(id) && (id !== "open" || (isKnownInboxKind(row.kind) && row.open.length > 0))),
  }, "item");
}

/** a known contact's own name or the alias given to them, for a row that names its sender. */
function friendName(snapshot: SocialSnapshot, key: PeerKey): string | undefined {
  const edge = liveEdge(snapshot, key);
  return edge?.alias ?? edge?.card?.name ?? undefined;
}

const handledItem = (state: InboxEntry["state"]) => state === "resolved" || state === "dismissed";

function failed(row: OutboxItem, at: number, now: number) {
  return entry(row.id, {
    kind: "request-failed", createdAt: at, from: personView(row.target, undefined),
    summary: { key: "inbox-notification-request-failed" },
    ...(row.expiresAt > now ? { actions: [{ id: "retry", label: "inbox-outbox-retry", role: "primary" }] } : {}),
  });
}

export async function readInboxSources(ctx: CoreContext): Promise<InboxEntry[]> {
  const now = ctx.clock.now();
  const snapshot = await ctx.read();
  const { allMemberships } = await readGroupRecords(ctx.store, now);
  const items = await ctx.inbox.list({ limit: 0xffff_ffff });
  const listed = items.ok && items.value.some(({ kind }) => kind === APP_ADDED) ? await ctx.inbox.listApps() : undefined;
  const apps = listed?.ok ? listed.value : [];
  const history = await ctx.devices?.readOwn();
  const currentKey = ctx.options.transport.self;
  const { notices } = projectDevices({ history, currentKey, now }, true);
  return [
    ...requests(snapshot, now),
    ...(await ctx.knocksAccess.records()).flatMap((knock) => {
      const { id, nodeId, direction, status, createdAt, processedAt } = knock;
      const peer = parsePeerKey(nodeId);
      if (!peer.ok) return [];
      if (direction === "outbound") return status === "pending" ? [] : [entry(id, {
        kind: "knock-outcome", from: personView(peer.peer_key, undefined), createdAt: processedAt ?? createdAt,
        summary: { key: "inbox-notification-access-outcome" },
      })];
      return [entry(id, {
        kind: "knock", from: personView(peer.peer_key, undefined), createdAt,
        // a resource knock names the app it asks into; the others keep the general line.
        summary: knock.scope.kind === "resource"
          ? { key: "inbox-notification-access-request-app", values: { app: knock.scope.resourceId } }
          : { key: "inbox-notification-access-request" },
        ...(status === "pending" ? {
          actions: [
            ...acceptDecline.filter(({ id: action }) => action !== "accept" || knock.scope.kind !== "resource"),
            { id: "ignore", label: "requests-action-ignore", role: "destructive" },
          ],
        } : { state: "resolved", resolution: { how: status, at: processedAt ?? createdAt } }),
      })];
    }),
    ...allMemberships.map(({ body, row }) => {
      const how = body.status === "member" ? "accepted" : row.deletedAt !== null ? "declined" :
        body.expiresAt != null && body.expiresAt <= now ? "expired" : undefined;
      return entry(row.id, {
        kind: "group-invite", createdAt: row.updatedAt, from: personView(body.owner, undefined),
        summary: { key: "inbox-summary-group" },
        ...(how === undefined ? { actions: acceptDecline } :
          { state: "resolved", resolution: { how, at: row.updatedAt } }),
      }, "group-invite", body.inviteId);
    }),
    ...(items.ok ? items.value.filter((row) => row.expiresAt > now).map((row) => item(row, snapshot, apps)) : []),
    ...notices.map(({ id, key, kind, at }) => entry(id, {
      kind: "security", createdAt: at, from: personView(key, undefined),
      summary: { key: "inbox-notification-security" }, resolution: { how: kind, at },
    })),
    ...(await ctx.outbox.failedRows()).filter(({ item }) => item.kind !== CHAT_OUTBOX).map(({ item, at }) => failed(item, at, now)),
  ];
}

