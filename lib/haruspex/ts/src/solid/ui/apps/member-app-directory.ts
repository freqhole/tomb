import { createMemo, createResource, type Accessor } from "solid-js";
import type { LocalPeer, PeerAccessSnapshot, PeerApps, PeerResult } from "../../../peer/peer.js";
import { logger } from "../../../log.js";
import { parsePeerKey } from "../../../identity/foundation/index.js";
import type { AppDirectory, AppView } from "./app-directory.js";

const log = logger("solid.apps.membership");
const rowId = (authority: string, app: string) => `member:${authority}/${app}`;

export function createMemberAppDirectory(
  access: Accessor<PeerAccessSnapshot | undefined>,
  peer: { apps?: PeerApps; access?: LocalPeer["access"] },
  nameOf: (authority: string) => string | undefined,
  run: (command: () => Promise<PeerResult>) => Promise<boolean>,
): AppDirectory {
  const entries = createMemo(() => {
    const rows = new Map<string, { app: string; authority: string; title?: string; access: "member" | "pending" }>();
    for (const knock of access()?.knocksOut ?? []) {
      const app = knock.metadata?.app;
      if (knock.status !== "pending" || typeof app !== "string" || knock.scope.kind !== "resource" || knock.scope.resourceId !== app) continue;
      const key = parsePeerKey(knock.nodeId);
      if (key.ok) rows.set(rowId(key.peer_key, app), { app, authority: key.peer_key, access: "pending" });
    }
    for (const joined of access()?.joinedApps ?? []) {
      rows.set(rowId(joined.authority, joined.app), { ...joined, access: "member" });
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
  const apps = createMemo(() => Array.from(entries(), ([id, membership]): AppView => {
    const registration = registrations.latest?.find(app => app.id === membership.app && app.relay?.key === membership.authority);
    return {
      ...registration,
      id,
      name: membership.title ?? registration?.name ?? membership.app,
      authority: nameOf(membership.authority) ?? membership.authority,
      access: membership.access,
    };
  }));
  return {
    get apps() { return apps(); },
    onRelayUse(id, use) {
      const row = entries().get(id);
      if (!row || !peer.apps || !apps().some(app => app.id === id && app.relay)) return;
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
  };
}
