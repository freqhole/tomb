import type { ConnectedInstancesView, GroupDetailView, GroupDirectoryView, MembershipCredentialView, TrustedGroupGrant } from "@freqhole/haruspex/solid/ui";
import { people } from "../../_data/cast";

export const club: GroupDetailView = {
  id: "record-club", name: "record club", role: "admin", bio: "share listening notes and club playlists.",
  members: [
    { person: people.rollo, role: "admin", lifetime: { kind: "never" } },
    { person: people.irma, role: "member", lifetime: { kind: "inactive", days: 90 }, canManage: true },
    { person: people.sluggo, role: "member", lifetime: { kind: "until", at: "2030-06-15" }, canManage: true },
  ],
};

export const credential: MembershipCredentialView = {
  group: { id: club.id, name: club.name, role: "member" },
  issuer: people.rollo.name,
  expires: { label: "dec 28, 2026", dateTime: "2026-12-28" },
  status: "valid",
};

export const directory = {
  group: club,
  visibility: "members",
  membership: true,
  entries: {
    people: [people.rollo, people.irma, people.nancy],
    apps: [
      { name: "playlistz", kind: "app", version: "1.2.0", namespaces: ["org.freqhole.playlists"], notice: { kind: "ok" } },
      { name: "record shelf", kind: "app", version: "0.8.0", namespaces: ["org.freqhole.catalog"], notice: { kind: "deprecated" } },
      { name: "listening room", kind: "app", version: "2.0.0", namespaces: ["org.freqhole.rooms"], notice: { kind: "update-required", min: "2.0.0" } },
      { name: "record club archive", kind: "organization", version: "1.0.0", namespaces: ["org.freqhole.archive"], notice: { kind: "unsupported-extension", namespace: "org.freqhole.archive" } },
    ],
  },
} satisfies GroupDirectoryView;

export const groups = [club, { id: "neighbors", name: "neighbors" }];
export const issuers = [people.rollo, people.irma];
export const rule: TrustedGroupGrant = { group: club, issuer: people.rollo, role: "viewer", resource: "listening-room" };
export const connected: ConnectedInstancesView = {
  instances: [
    { id: "rollo-instance", name: "rollo's instance", accepts: [rule], lastSeen: { label: "dec 21, 2026", dateTime: "2026-12-21" } },
    { id: "butch-instance", name: "butch's instance", accepts: [rule], lastSeen: null },
    { id: "irma-instance", name: "irma's instance", accepts: [], lastSeen: null },
  ],
};
