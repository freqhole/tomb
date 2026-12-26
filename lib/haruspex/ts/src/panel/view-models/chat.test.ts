import { expect, it } from "vitest";
import type { PeerKey } from "../../identity/index.js";
import type { PersonView } from "./add-friend.js";
import { chatConversation, chatMessage } from "./chat.js";

const person = (id: string): PersonView => ({ id, name: id, initials: id[0], tone: "blue", description: "" });
const message = (id: string, author: string, sentAt: number) =>
  ({ id, threadId: "t", author: author as PeerKey, sentAt, text: id, contentType: "haruspex:chat" as const });

it("derives the conversation kind from the member count only", () => {
  const base = { id: "t", createdAt: 1, lastActivityAt: 5, unread: 2, muted: false, lastMessage: message("m", "sluggo", 5) as never };
  expect(chatConversation({ ...base, members: [person("sluggo")] }, () => "online"))
    .toMatchObject({ kind: "direct", personId: "sluggo", presence: "online", lastMessage: "m", unread: 2, lastActivityAt: 5 });
  expect(chatConversation({ ...base, members: [person("sluggo"), person("rollo")] }, () => "online"))
    .toMatchObject({ kind: "group", name: "sluggo, rollo", members: [{ id: "sluggo" }, { id: "rollo" }] });
});

it("maps direction, status, sender and readers", () => {
  const context = {
    self: "nancy", members: [person("sluggo")], reads: new Map([["sluggo", { at: 2, id: "b" }]]), timeLabel: String,
  };
  expect(chatMessage({ ...message("b", "nancy", 2), status: "delivered" }, context))
    .toMatchObject({ direction: "own", status: "delivered", timeLabel: "2", readers: [{ id: "sluggo" }] });
  expect(chatMessage(message("c", "nancy", 3), context)).not.toHaveProperty("readers");
  expect(chatMessage(message("a", "sluggo", 1), context)).toMatchObject({ direction: "theirs", sender: "sluggo" });
});
