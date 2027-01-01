// static cast data shared by the panel stories. ids and dates are made up and fixed so stories stay stable.
import { castKey, storyPeople } from "@freqhole/haruspex/testing";
import type { Peer } from "@freqhole/haruspex/peer";
import type { PersonView } from "@freqhole/haruspex/solid/ui";
import nancyAvatar from "./nancy.png?inline";

export type CastName = keyof typeof storyPeople;
export { nancyAvatar };
export const people: Record<CastName, PersonView> = {
  ...storyPeople,
  nancy: { ...storyPeople.nancy, picture: nancyAvatar },
};

export async function setNancyAvatar(peer: Pick<Peer, "profile">) {
  const result = await peer.profile.update({ avatar: nancyAvatar });
  if (!result.ok) throw new Error(`could not set nancy's sample avatar: ${result.reason}`);
}

export const castRoles: Record<CastName, string> = {
  nancy: "you, the main viewpoint",
  sluggo: "the close friend with requests waiting",
  fritzi: "the aunt who is often offline",
  rollo: "the nearby friend",
  butch: "the friend reached through a relay",
  irma: "the record club organizer",
  oona: "a hub node",
  phil: "an offline hub node behind a relay",
  agnes: "the friend who keeps odd hours and is usually offline",
};

// first and last few hex digits of the deterministic cast key from the testing export
export function shortCastKey(name: CastName): string {
  const hex = castKey(name).slice(castKey(name).indexOf(":") + 1);
  return `${hex.slice(0, 4)}…${hex.slice(-4)}`;
}

export const castNames = Object.keys(storyPeople) as CastName[];

export interface PanelFriendData {
  alias?: string;
  presence: "online" | "offline" | "nearby";
  relayed?: boolean;
  hub?: boolean;
  peerId: string;
  shortId: string;
  addedLabel: string;
  addedAt: string;
  tags?: readonly string[];
}

const peerId = (hex: string) => `ed25519-v1:${hex.repeat(64 / hex.length)}`;

export const panelFriends: Record<Exclude<CastName, "nancy">, PanelFriendData> = {
  sluggo: { presence: "online", peerId: peerId("5a1d"), shortId: "5a1d…5a1d", addedLabel: "added aug 2, 2026", addedAt: "2026-08-02", tags: ["neighbors", "record club"] },
  fritzi: { alias: "aunt fritzi", presence: "offline", peerId: peerId("f421"), shortId: "f421…f421", addedLabel: "added mar 14, 2026", addedAt: "2026-03-14", tags: ["neighbors"] },
  rollo: { presence: "nearby", peerId: peerId("7011"), shortId: "7011…7011", addedLabel: "added oct 30, 2026", addedAt: "2026-10-30" },
  butch: { presence: "offline", relayed: true, peerId: peerId("b7c4"), shortId: "b7c4…b7c4", addedLabel: "added jan 9, 2026", addedAt: "2026-01-09" },
  irma: { alias: "club irma", presence: "online", peerId: peerId("1a2b"), shortId: "1a2b…1a2b", addedLabel: "added jun 21, 2026", addedAt: "2026-06-21", tags: ["record club"] },
  oona: { presence: "online", hub: true, peerId: peerId("00aa"), shortId: "00aa…00aa", addedLabel: "added feb 1, 2026", addedAt: "2026-02-01", tags: ["hub nodes"] },
  phil: { presence: "offline", hub: true, relayed: true, peerId: peerId("ff01"), shortId: "ff01…ff01", addedLabel: "added may 5, 2026", addedAt: "2026-05-05", tags: ["hub nodes"] },
  agnes: { presence: "offline", peerId: peerId("a9e5"), shortId: "a9e5…a9e5", addedLabel: "added sep 12, 2026", addedAt: "2026-09-12" },
};

export const panelTags = ["neighbors", "record club", "hub nodes"] as const;

export const nancyPeerId = peerId("ace0");
export const nancyShortId = "ace0…ace0";
