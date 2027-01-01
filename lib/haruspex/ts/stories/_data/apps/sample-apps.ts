// sample apps from nancy's point of view: she runs freqhole, uses skein, and can ask to get into the rest.
// they sit behind the same binding a real host uses; freqhole answers the admin commands from memory.
import { appAccountPerson, createAppHostDirectory, type AppHost } from "@freqhole/haruspex/solid";
import type { AppDirectory, PersonView } from "@freqhole/haruspex/solid/ui";
import type { AdminDispatch } from "@freqhole/haruspex/admin";
import type { KnockStore, KnockTransport } from "@freqhole/haruspex/knock";
import type { CastName } from "../cast";
import freqholeSvg from "../freqhole.svg?raw";
import skeinIcon from "../skein.png?inline";

// avatars only take base64 data urls, and an inlined svg comes out url-encoded.
const freqholeIcon = `data:image/svg+xml;base64,${btoa(freqholeSvg)}`;

export { freqholeIcon, skeinIcon };

const seconds = (iso: string) => Math.floor(Date.parse(iso) / 1000);

interface SampleUser { id: string; username: string; role: string; haruspex_user_id: string; created_at: number; updated_at: number }
interface SampleKnock { id: string; node_id: string; username: string; message: string; status: "pending" | "accepted" | "rejected"; created_at: number }

/** an app host held in memory that answers the admin commands the binding sends. */
function sampleAdminHost(person: (name: CastName) => PersonView, knockCount = 2): AdminDispatch {
  const user = (name: CastName, role: string): SampleUser => ({
    id: `user-${name}`, username: person(name).name, role, haruspex_user_id: person(name).id, created_at: 1, updated_at: 1,
  });
  const knock = (id: string, name: CastName, message: string, iso: string): SampleKnock => ({
    id, node_id: person(name).id, username: person(name).name, message, status: "pending", created_at: seconds(iso),
  });
  const info = {
    name: "freqhole",
    description: "a music library that lives on your own machine and plays anywhere you are.",
    image_url: freqholeIcon,
  };
  let users = [user("nancy", "root"), user("sluggo", "admin"), user("rollo", "member")];
  let knocks = [
    knock("knock-agnes", "agnes", "could i get in? i want to hear the tape you made.", "2026-12-24T09:30:00Z"),
    knock("knock-phil", "phil", "", "2026-12-23T18:05:00Z"),
    knock("knock-irma", "irma", "sluggo sent me the link to the mixtape.", "2026-12-22T21:40:00Z"),
  ].slice(0, knockCount);
  const decide = (id: string, status: SampleKnock["status"]) => {
    const found = knocks.find(entry => entry.id === id);
    knocks = knocks.map(entry => entry.id === id ? { ...entry, status } : entry);
    return found;
  };
  return {
    async dispatchOrThrow(command, args) {
      const input = (args ?? {}) as Record<string, string | undefined>;
      switch (command) {
        case "server_info": return info;
        case "server_get_image_thumbnail": throw new Error("no server image configured");
        case "users_list": return users;
        case "knocks_list": return knocks;
        case "knocks_accept": {
          const accepted = decide(input.knock_id ?? "", "accepted");
          if (accepted) users = [...users, {
            id: `user-${accepted.node_id}`, username: accepted.username, role: input.role ?? "member",
            haruspex_user_id: accepted.node_id, created_at: 1, updated_at: 1,
          }];
          return null;
        }
        case "knocks_reject": decide(input.knock_id ?? "", "rejected"); return null;
        case "users_update_role":
          users = users.map(entry => entry.id === input.user_id ? { ...entry, role: input.role ?? entry.role } : entry);
          return null;
        case "users_delete": users = users.filter(entry => entry.id !== input.user_id); return null;
        case "server_update_info":
          if (input.name) info.name = input.name;
          if (input.description !== undefined) info.description = input.description;
          return null;
        case "server_update_image": if (input.data) info.image_url = input.data; return null;
        default: throw new Error(`the sample host has no ${command} command`);
      }
    },
  };
}

/** a knock target that remembers what was sent and acknowledges it. */
function sampleKnockTarget(nodeId: string) {
  const store = { createKnock: async (input: { id: string }) => ({ ...input, status: "pending" }) } as unknown as KnockStore;
  const transport: KnockTransport = {
    sendKnock: async (_node, request) => ({ knockId: request.knockId, ackerNodeId: nodeId }),
    checkKnockStatus: async (_node, request) => ({ knockId: request.knockId, status: "pending" }),
  };
  return { store, transport, nodeId };
}

export interface SampleAppOptions {
  /** how many people are asking to get into freqhole (0 to 3; two unless set). */
  knocks?: number;
}

/** nancy's apps, each a host the binding reaches like a real one. */
export function sampleAppHosts(person: (name: CastName) => PersonView, options: SampleAppOptions = {}): AppHost[] {
  return [
    { id: "freqhole", name: "freqhole", icon: freqholeIcon, admin: sampleAdminHost(person, options.knocks) },
    { id: "skein", name: "skein", icon: skeinIcon, access: "member", description: "threads and shares for your friends and groups." },
    { id: "playlistz", name: "playlistz", description: "playlists passed hand to hand.", knock: sampleKnockTarget("playlistz-host") },
    { id: "record-shelf", name: "record shelf", description: "catalog the records on your shelf and lend them out.", knock: sampleKnockTarget("record-shelf-host") },
    { id: "canvas", name: "canvas" },
  ];
}

/** the sample apps behind the real binding; app accounts and requesters show as cast members when they are one. */
export function createSampleAppDirectory(person: (name: CastName) => PersonView, cast: readonly CastName[], options: SampleAppOptions = {}): AppDirectory {
  const byId = new Map(cast.map(name => [person(name).id, person(name)]));
  return createAppHostDirectory({
    hosts: sampleAppHosts(person, options),
    person: (_app, account) => byId.get(account.id) ?? appAccountPerson(account.id, account.username),
  });
}
