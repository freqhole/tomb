import type { AdminRequest } from "../../../peer/admin.js";
import { withRequestProfile } from "../../../panel/view-models/add-friend.js";
import type { AppDirectory, AppKnockView } from "./app-directory.js";

/** apply one administered resource's authority-projected trust and cards to its matching requests. */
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
          const { trust: _untrustedTrust, ...base } = knock;
          const { trust: projection, profile } = trusted.get(knock.id) ?? {};
          const view = { ...base, person: withRequestProfile(base.person, profile) };
          if (!projection) return view;
          if (projection.limited) return { ...view, trust: { limited: { otherApp: projection.otherApp === true } } };
          const trust = {
            ...(projection.friend ? { friend: true } : {}),
            ...(projection.mutualFriends?.length ? { mutualFriends: projection.mutualFriends } : {}),
            ...(projection.otherApps.length ? { apps: projection.otherApps.map(({ app: name }) => name) } : {}),
            ...(projection.newIdentity ? { newIdentity: true } : {}),
          };
          return Object.keys(trust).length ? { ...view, trust } : view;
        }),
      };
    }),
  };
}
