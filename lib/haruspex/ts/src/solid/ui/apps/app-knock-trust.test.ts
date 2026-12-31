import { describe, expect, it } from "vitest";
import type { AdminRequest, AdminRequestTrust } from "../../../peer/admin.js";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import { makeAdminRequestTrust } from "../../../testing/fixtures/knock-fixtures.js";
import type { AppDirectory, AppKnockView } from "./app-directory.js";
import { withAdminRequestTrust } from "./app-knock-trust.js";

const person = (id: string): PersonView => ({
  id, name: "agnes", initials: "A", tone: "pink", description: "",
});

const request = (id: string, trust?: AdminRequest["trust"]): AdminRequest => ({
  id, nodeId: "transport-node", name: "agnes", message: "", status: "pending", createdAt: 1,
  ...(trust ? { trust } : {}),
});

const app = (id: string, trust?: AppKnockView["trust"]): AppDirectory["apps"][number] => ({
  id, name: id, access: "admin",
  knocks: [{ id: "same-request", person: person("transport-node"), ...(trust ? { trust } : {}) }],
});

describe("withAdminRequestTrust", () => {
  it("uses only the authority projection for a matching resource request, not the node id or old view claims", () => {
    const directory: AppDirectory = { apps: [app("freqhole", { friend: true, apps: ["claimed-app"] })] };
    const requests = [request("same-request", makeAdminRequestTrust({ otherApps: [{ app: "skein", role: "viewer" }] }))];

    expect(withAdminRequestTrust(directory, "freqhole", requests).apps[0]?.knocks?.[0]?.trust)
      .toEqual({ apps: ["skein"] });
  });

  it("shows new-to-you only when the authority explicitly reports a new identity", () => {
    const directory: AppDirectory = { apps: [app("freqhole")] };
    const trusted = request("same-request", makeAdminRequestTrust({ newIdentity: true }));
    const known = request("same-request", makeAdminRequestTrust());

    expect(withAdminRequestTrust(directory, "freqhole", [trusted]).apps[0]?.knocks?.[0]?.trust)
      .toEqual({ newIdentity: true });
    expect(withAdminRequestTrust(directory, "freqhole", [known]).apps[0]?.knocks?.[0]?.trust).toBeUndefined();
  });

  it("uses the selected administered app's requests even when another app has the same request id", () => {
    const directory: AppDirectory = { apps: [app("freqhole"), app("skein")] };
    const profile = { name: "", bio: "only this", avatar: null, accent: null };
    const requests = [{ ...request("same-request", makeAdminRequestTrust({ requesterIdentity: "skein-identity", friend: true })), profile }];

    const selected = withAdminRequestTrust(directory, "skein", requests);
    expect(selected.apps.find(entry => entry.id === "skein")?.knocks?.[0])
      .toMatchObject({ trust: { friend: true }, person: { name: "agnes", bio: "only this", profile } });
    expect(selected.apps.find(entry => entry.id === "freqhole")?.knocks?.[0])
      .toEqual(app("freqhole").knocks?.[0]);
  });

  it("removes any trust view when the matching authority request has no projection", () => {
    const directory: AppDirectory = { apps: [app("freqhole", { friend: true })] };

    expect(withAdminRequestTrust(directory, "freqhole", [request("same-request")])
      .apps[0]?.knocks?.[0]?.trust).toBeUndefined();
  });

  it("carries mutual friends for the authority and only new or another app for a second admin", () => {
    const directory: AppDirectory = { apps: [app("freqhole")] };
    const trust = (fields: Partial<AdminRequestTrust>) =>
      withAdminRequestTrust(directory, "freqhole", [request("same-request", makeAdminRequestTrust(fields))]).apps[0]?.knocks?.[0]?.trust;

    expect(trust({ mutualFriends: ["fritzi"] })).toEqual({ mutualFriends: ["fritzi"] });
    expect(trust({ limited: true, otherApp: true, friend: true, mutualFriends: ["fritzi"] }))
      .toEqual({ limited: { otherApp: true } });
    expect(trust({ limited: true, newIdentity: true })).toEqual({ limited: { otherApp: false } });
  });
});
