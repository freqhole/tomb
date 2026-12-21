import { describe, expect, it } from "vitest";
import { parsePeerKey } from "../identity/index.js";
import { friendEdgeSchema } from "../record/friend-edge.js";
import type { ContactSnapshot } from "../social/profile/contact.js";
import { projectFriends, projectProfile } from "./people.js";

const parsed = parsePeerKey("ed25519-v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
if (!parsed.ok) throw new Error("invalid peer");
const peer = parsed.peer_key;
const edge = friendEdgeSchema().parse({
  id: "edge-1", rev: 1, updated_at: 1, deleted_at: null, v: 1,
  peer_key: peer, peer_key_status: "resolved", iroh_node_id: null,
  status: "accepted", direction: "inbound", alias: null, tags: [], card: null, last_seen_at: null,
  created_at: 1, ext: {},
});
const contact: ContactSnapshot = {
  peer, profile: { name: "friend", bio: "hello", avatar: null, accent: null },
};

describe("people panel projections", () => {
  it("uses contact presentation and private aliases without treating them as proof", () => {
    expect(projectFriends([edge], [contact])).toEqual([{
      id: "edge-1", title: "friend", subtitle: "hello", kind: "friend", safe: false,
    }]);
    expect(projectFriends([{ ...edge, alias: "local name", tags: ["group"] }], [contact]))
      .toEqual([{ id: "edge-1", title: "local name", subtitle: "hello", kind: "friend", safe: false }]);
    expect(projectFriends([edge], [])[0]?.title).toBe(peer);
  });

  it("excludes blocked, pending, deleted and unresolved relationships", () => {
    expect(projectFriends([
      { ...edge, status: "blocked" },
      { ...edge, status: "pending" },
      { ...edge, deleted_at: 2 },
      { ...edge, peer_key: null, peer_key_status: "unresolved" },
    ], [contact])).toEqual([]);
  });

  it("projects only known profile presentation fields", () => {
    expect(projectProfile(null)).toEqual([]);
    expect(projectProfile({ display_name: "me", bio: "about me", ext: { "app.private": { v: 1 } } }))
      .toEqual([{ id: "profile", title: "me", subtitle: "about me", kind: "profile", safe: false }]);
  });
});
