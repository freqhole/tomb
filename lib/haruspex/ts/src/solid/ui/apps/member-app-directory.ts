import { createMemo, createResource, type Accessor } from "solid-js";
import type { LocalPeer, PeerApps, PeerResult, PeerSnapshot } from "../../../peer/peer.js";
import { logger } from "../../../log.js";
import { parsePeerKey } from "../../../identity/foundation/index.js";
import type { AppDirectory, AppView } from "./app-directory.js";

const log = logger("solid.apps.membership");
const memberPrefix = "member:";
export const memberAppRowId = (authority: string, app: string) => `${memberPrefix}${authority}/${app}`;
function memberAppRoute(id: string) {
  const separator = id.indexOf("/", memberPrefix.length);
  if (!id.startsWith(memberPrefix) || separator < 0) return;
  const key = parsePeerKey(id.slice(memberPrefix.length, separator));
  const app = id.slice(separator + 1);
  if (key.ok && app && memberAppRowId(key.peer_key, app) === id) return { authority: key.peer_key, app };
}
export const isMemberAppRowId = (id: string): boolean => memberAppRoute(id) !== undefined;

export function createMemberAppDirectory(
  snapshot: Accessor<Pick<PeerSnapshot, "access" | "friendHostedApps">>,
  peer: { apps?: PeerApps; access?: LocalPeer["access"] },
  nameOf: (authority: string) => string | undefined,
  run: (command: () => Promise<PeerResult>) => Promise<boolean>,
) {
  const access = () => snapshot().access;
  const hosted = createMemo(() => {
    const rows = new Map<string, { app: string; authority: string; title: string }>();
    for (const [authority, apps] of Object.entries(snapshot().friendHostedApps ?? {})) {
      const key = parsePeerKey(authority);
      if (!key.ok || !nameOf(key.peer_key)) continue;
      for (const { id: app, name: title } of apps) {
        rows.set(memberAppRowId(key.peer_key, app), { app, authority: key.peer_key, title });
      }
    }
    return rows;
  });
  const entries = createMemo(() => {
    const rows = new Map<string, { app: string; authority: string; title?: string; access: "member" | "pending" }>();
    for (const knock of access()?.knocksOut ?? []) {
      const app = knock.metadata?.app;
      if (knock.status !== "pending" || typeof app !== "string" || knock.scope.kind !== "resource" || knock.scope.resourceId !== app) continue;
      const key = parsePeerKey(knock.nodeId);
      if (key.ok) rows.set(memberAppRowId(key.peer_key, app), { app, authority: key.peer_key, access: "pending" });
    }
    for (const joined of access()?.joinedApps ?? []) {
      rows.set(memberAppRowId(joined.authority, joined.app), { ...joined, access: "member" });
    }
    return rows;
  });
  const [registrations] = createResource(
    () => entries().size && peer.apps ? access() : undefined,
    async () => {
      try {
        const result = await peer.apps?.list();
        return result?.ok ? result.value : [];
      } catch {
        log.warn("registry-unavailable", "app display and relay settings unavailable");
        return [];
      }
    },
  );
  const apps = createMemo(() => new Map(Array.from(entries(), ([id, membership]): [string, AppView] => {
    const registration = registrations.latest?.find(app => app.id === membership.app && app.relay?.key === membership.authority);
    return [id, {
      ...registration,
      id,
      name: membership.title ?? hosted().get(id)?.title ?? registration?.name ?? membership.app,
      authority: nameOf(membership.authority) ?? membership.authority,
      access: membership.access,
    }];
  })));
  const unjoined = (id: string, row: { app: string; authority: string; title?: string }): AppView => ({
    id, name: row.title ?? row.app, authority: nameOf(row.authority) ?? row.authority, access: "none",
  });
  const directory: AppDirectory & {
    hostedBy(authority: string): AppView[];
    forDetail(id: string): AppDirectory | undefined;
  } = {
    get apps() { return [...apps().values()]; },
    get onKnock(): AppDirectory["onKnock"] {
      const requester = peer.access;
      if (!requester || !access()) return undefined;
      return (id, { message }) => {
        const row = hosted().get(id);
        if (!row || entries().has(id)) return;
        void run(async () => {
          const result = await requester.knockForApp(row.app, row.authority, { kind: "resource", resourceId: row.app }, message);
          return result.ok ? result : { ok: false, reason: "failed", detail: result.detail };
        });
      };
    },
    onRelayUse(id, use) {
      const row = entries().get(id);
      if (!row || !peer.apps || !apps().get(id)?.relay) return;
      void run(async () => {
        const result = await peer.apps!.setRelayUse(row.app, use);
        return result.ok ? result : { ok: false, reason: "failed", detail: result.detail };
      });
    },
    get onRemoveJoinedApp() {
      if (!peer.access?.removeJoinedApp) return undefined;
      return async (id: string) => {
        const row = entries().get(id);
        return row?.access === "member" && run(() => peer.access!.removeJoinedApp(row.authority, row.app));
      };
    },
    hostedBy(authority: string) {
      return Array.from(hosted()).flatMap(([id, row]) => row.authority === authority
        ? [apps().get(id) ?? unjoined(id, row)] : []);
    },
    forDetail(id: string): AppDirectory | undefined {
      const route = memberAppRoute(id);
      if (!route || !access()) return;
      const listing = hosted().get(id);
      // like listings, a fallback row is only kept for a friend's host, never a bare key.
      const app = apps().get(id) ?? ((listing ?? nameOf(route.authority)) ? unjoined(id, listing ?? route) : undefined);
      if (!app) return;
      return {
        apps: [app],
        onKnock: listing ? directory.onKnock : undefined,
        onRelayUse: directory.onRelayUse,
        onRemoveJoinedApp: directory.onRemoveJoinedApp,
      };
    },
  };
  return directory;
}
