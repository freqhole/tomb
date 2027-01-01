import { parsePeerKey } from "../../../ts/src/identity/index.ts";
import { decodeShareToken } from "../../../ts/src/share/codec.js";
import { WALL } from "./local.ts";

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function wallInviteAuthority(text: string) {
  const invite = decodeShareToken(text);
  if (invite?.kind !== "invite" || invite.resourceId !== WALL) return;
  const authority = parsePeerKey(invite.nodeId);
  return authority.ok ? authority.peer_key : undefined;
}

/** read the wall link exposed by the local necropolis cast host. */
export async function castWallLink(): Promise<string | undefined> {
  const response = await fetch("./cast-links.json", { cache: "no-store" }).catch(() => undefined);
  if (!response?.ok) return undefined;
  const links: unknown = await response.json().catch(() => undefined);
  const app = object(links) && object(links.apps) ? links.apps[WALL] : undefined;
  const link = object(app) ? app.link : undefined;
  if (typeof link !== "string") return undefined;
  const parsed = parsePeerKey(link);
  return parsed.ok ? parsed.peer_key : undefined;
}

