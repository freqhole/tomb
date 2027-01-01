import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import type { PeerSnapshot } from "../../peer/api.js";
import { DEFAULT_SOCIAL_LIMITS } from "../../social/core/limits.js";
import type { PersonView } from "./add-friend.js";
import { friendDetailView, projectFriendApps, type FriendAppAccess } from "./friend-detail.js";

const person = (id: string, name: string): PersonView => ({ id, name, initials: name[0]!, tone: "pink", description: "" });
const sluggo = person("sluggo", "sluggo"), nancy = person("nancy", "nancy");
const group = (id: string, name: string, owner: PersonView) => ({ id, name, role: "member" as const, owner });

const snapshot = (tags: string[]) => ({
  friends: { groups: [{ id: "all", heading: "friends", friends: [
    { person: { ...sluggo, status: { text: "practicing" } }, presence: "online" as const, alias: "slug", tags },
  ] }] },
  groups: {
    owned: [
      { ...group("g2", "garden club", nancy), members: [{ person: sluggo }], pendingInvites: [] },
      { ...group("g3", "book club", nancy), members: [], pendingInvites: [] },
    ],
    memberOf: [group("g1", "band", sluggo)],
    invites: [],
  },
  limits: { effective: { ...DEFAULT_SOCIAL_LIMITS, tagsPerFriend: 2 }, current: { friends: 1, groups: 2, pendingInvites: 0, pendingRequests: 0, tags: 2 } },
}) as unknown as Pick<PeerSnapshot, "friends" | "groups" | "limits">;

it("shows a friend's labels, shared groups and the actions they allow", () => {
  expect(friendDetailView(snapshot(["work"]), "sluggo")).toMatchObject({
    alias: "slug", tags: ["work"], status: { source: "status", text: "practicing" }, presence: "online",
    sharedGroups: [{ id: "g1", name: "band", role: "member" }, { id: "g2", name: "garden club", role: "owner" }],
    actions: ["alias", "tag", "untag", "remove", "block"],
    limits: { tagsPerFriend: { max: 2, current: 1 }, tags: { max: DEFAULT_SOCIAL_LIMITS.tags, current: 2 } },
  });
  expect(friendDetailView(snapshot(["work", "school"]), "sluggo")?.actions).toEqual(["alias", "untag", "remove", "block"]);
  expect(friendDetailView(snapshot([]), "sluggo")?.actions).toEqual(["alias", "tag", "remove", "block"]);
  expect(friendDetailView(snapshot([]), "rollo")).toBeUndefined();
});

const { cases } = JSON.parse(readFileSync(
  new URL("../../../../rust/fixtures/inbox/app-visibility.json", import.meta.url), "utf8",
)) as { cases: (Omit<FriendAppAccess, "id"> & { shared?: boolean; canRequestAccess?: boolean })[] };

it.each(cases)("projects host-confirmed app access: $name", ({ shared, canRequestAccess, ...access }) => {
  const apps = projectFriendApps([{ id: "app", ...access }]);
  if (shared === undefined) expect(apps).toEqual([]);
  else expect(apps).toMatchObject([{ id: "app", shared, canRequestAccess }]);
});

it("projects only the accepted friend's access and caps the preview after filtering", () => {
  const read = vi.fn((): FriendAppAccess[] => ["e", "a", "d", "c", "b"].map(id => ({
    id, name: id, relayUse: "use", ownerRole: "admin", viewerRole: null, ...(id === "a" ? { visibility: "invite_only" } : {}),
  })));
  expect(friendDetailView(snapshot([]), "rollo", read)).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
  const view = friendDetailView(snapshot([]), "sluggo", read);
  expect(read).toHaveBeenCalledExactlyOnceWith("sluggo");
  expect(view?.apps.map(app => app.id)).toEqual(["b", "c", "d", "e"]);
  expect(view?.appsPreview.apps.map(app => app.id)).toEqual(["b", "c", "d"]);
  expect(view?.appsPreview.moreCount).toBe(1);
  expect(friendDetailView(snapshot([]), "sluggo")?.apps).toEqual([]);
});
