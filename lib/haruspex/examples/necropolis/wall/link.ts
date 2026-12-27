import { parsePeerKey } from "../../../ts/src/identity/index.ts";

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export const wallLinkText = (text: string) => text.trim().split(/\s+/).at(-1) ?? "";

/** read the wall link exposed by the local necropolis cast host. */
export async function castWallLink(): Promise<string | undefined> {
  const response = await fetch("./cast-links.json", { cache: "no-store" }).catch(() => undefined);
  if (!response?.ok) return undefined;
  const links: unknown = await response.json().catch(() => undefined);
  const link = object(links) && object(links.apps) && object(links.apps.wall) ? links.apps.wall.link : undefined;
  if (typeof link !== "string") return undefined;
  const parsed = parsePeerKey(link);
  return parsed.ok ? parsed.peer_key : undefined;
}

