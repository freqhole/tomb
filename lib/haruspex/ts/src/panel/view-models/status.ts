import type { PersonView } from "./add-friend.js";

/**
 * the second line under a person's name: the status (its emoji first) while one is set, else the
 * bio. a friend row, a profile card and a hover card all read it the same way; `source` tells the
 * view which it got, so it can style a status apart from a bio.
 */
export function statusLine(person: Pick<PersonView, "status" | "bio">):
  { readonly source: "status" | "bio"; readonly text: string; readonly emoji?: string } | undefined {
  const { status, bio } = person;
  if (status) return { source: "status", text: status.text, ...(status.emoji ? { emoji: status.emoji } : {}) };
  return bio ? { source: "bio", text: bio } : undefined;
}
