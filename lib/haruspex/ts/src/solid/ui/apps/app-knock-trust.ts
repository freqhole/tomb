import type { AdminRequest } from "../../../peer/admin.js";
import type { AppDirectory, AppKnockView } from "./app-directory.js";

/** apply one administered resource's authority-projected trust to its matching requests. */
export function withAdminRequestTrust(
  directory: AppDirectory,
  resourceId: string,
  requests: readonly AdminRequest[],
): AppDirectory {
  const trusted = new Map(requests
    .filter(request => request.status === "pending")
    .map(request => [request.id, request] as const));
  return {
    ...directory,
    apps: directory.apps.map(app => {
      if (app.id !== resourceId || app.access !== "admin" || !app.knocks?.length) return app;
      return {
        ...app,
        knocks: app.knocks.map((knock: AppKnockView) => {
          const { trust: _untrustedTrust, ...view } = knock;
          const projection = trusted.get(knock.id)?.trust;
          if (!projection) return view;
          const trust = {
            ...(projection.friend ? { friend: true } : {}),
            ...(projection.otherApps.length ? { apps: projection.otherApps.map(({ app: name }) => name) } : {}),
            ...(projection.newIdentity ? { newIdentity: true } : {}),
          };
          return Object.keys(trust).length ? { ...view, trust } : view;
        }),
      };
    }),
  };
}
