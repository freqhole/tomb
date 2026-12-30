import { describe, expect, it } from "vitest";
import type { AdminRequest } from "../../../peer/admin.js";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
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
    const requests = [request("same-request", {
      requesterIdentity: "verified-identity",
      friend: false,
      otherApps: [{ app: "skein", role: "viewer" }],
      newIdentity: false,
    })];

    expect(withAdminRequestTrust(directory, "freqhole", requests).apps[0]?.knocks?.[0]?.trust)
      .toEqual({ apps: ["skein"] });
  });

  it("shows new-to-you only when the authority explicitly reports a new identity", () => {
    const directory: AppDirectory = { apps: [app("freqhole")] };
    const trusted = request("same-request", {
      requesterIdentity: "verified-identity", friend: false, otherApps: [], newIdentity: true,
    });
    const known = request("same-request", {
      requesterIdentity: "verified-identity", friend: false, otherApps: [], newIdentity: false,
    });

    expect(withAdminRequestTrust(directory, "freqhole", [trusted]).apps[0]?.knocks?.[0]?.trust)
      .toEqual({ newIdentity: true });
    expect(withAdminRequestTrust(directory, "freqhole", [known]).apps[0]?.knocks?.[0]?.trust).toBeUndefined();
  });

  it("uses the selected administered app's requests even when another app has the same request id", () => {
    const directory: AppDirectory = { apps: [app("freqhole"), app("skein")] };
    const profile = { name: "", bio: "only this", avatar: null, accent: null };
    const requests = [{ ...request("same-request", {
      requesterIdentity: "skein-identity", friend: true, otherApps: [], newIdentity: false,
    }), profile }];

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
});
