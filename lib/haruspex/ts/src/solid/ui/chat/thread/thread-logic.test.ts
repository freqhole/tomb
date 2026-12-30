// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { splitAvatarStack } from "../../people/member-avatar-stack.jsx";
import type { ChatMessage } from "../types.js";
import { countAppended, findUnreadDividerId, newestOwnId, placeDelivery, placeReadReceipts } from "./thread-logic.js";

const theirs = (id: string, readers?: ChatMessage["readers"]): ChatMessage => ({ id, direction: "theirs", sender: "sluggo", text: id, timeLabel: "6:00 pm", readers });
const own = (id: string, readers?: ChatMessage["readers"]): ChatMessage => ({ id, direction: "own", text: id, timeLabel: "6:00 pm", readers });

describe("thread logic", () => {
  it("puts the new line before the first message from someone else after the marker, only with more than one", () => {
    const messages = [theirs("a"), own("b"), own("c"), theirs("d"), theirs("e")];
    expect(findUnreadDividerId(messages, "a")).toBe("d");
    expect(findUnreadDividerId(messages, "d")).toBeUndefined();
    expect(findUnreadDividerId(messages, "e")).toBeUndefined();
    expect(findUnreadDividerId(messages, undefined)).toBeUndefined();
    expect(findUnreadDividerId(messages, "not loaded")).toBeUndefined();
  });

  it("shows each reader only on the latest message they have read", () => {
    const nancy = { id: "nancy", name: "nancy" };
    const sluggo = { id: "sluggo", name: "sluggo", accent: "pink" as const };
    const placed = placeReadReceipts([theirs("a", [nancy, sluggo]), own("b", [nancy]), theirs("c")]);
    expect(Object.fromEntries(placed)).toEqual({ a: [sluggo], b: [nancy] });
    expect(Object.fromEntries(placeReadReceipts([own("a", [sluggo]), own("b", [sluggo]), own("c")])))
      .toEqual({ b: [sluggo] });
  });

  it("shows delivery only under the newest own message that is not deleted", () => {
    const nancy = { id: "nancy", name: "nancy" };
    const sluggo = { id: "sluggo", name: "sluggo" };
    const sent = (id: string, deliveredTo?: ChatMessage["deliveredTo"], deleted?: boolean): ChatMessage => ({ ...own(id), deliveredTo, deleted });
    expect(placeDelivery([sent("a", [nancy]), sent("b", [nancy, sluggo]), theirs("c"), sent("d")])).toEqual({ id: "b", to: [nancy, sluggo] });
    expect(placeDelivery([sent("a", [nancy]), sent("b", [sluggo], true)])).toEqual({ id: "a", to: [nancy] });
    expect(placeDelivery([theirs("a")])).toBeUndefined();
  });

  it("drops readers of that message or a later one from delivery, since a read implies delivery", () => {
    const irma = { id: "irma", name: "irma" };
    const sluggo = { id: "sluggo", name: "sluggo" };
    const oona = { id: "oona", name: "oona" };
    const sent: ChatMessage = { ...own("a"), deliveredTo: [irma, sluggo, oona] };
    expect(placeDelivery([theirs("z", [oona]), sent, theirs("b", [irma])])).toEqual({ id: "a", to: [sluggo, oona] });
    expect(placeDelivery([{ ...sent, readers: [irma, sluggo, oona] }])).toEqual({ id: "a", to: [] });
  });

  it("finds the newest own message that is not deleted", () => {
    expect(newestOwnId([own("a"), own("b"), theirs("c")])).toBe("b");
    expect(newestOwnId([own("a"), { ...own("b"), deleted: true }])).toBe("a");
    expect(newestOwnId([theirs("a")])).toBeUndefined();
  });

  it("counts only appended messages", () => {
    const messages = [theirs("a"), theirs("b"), theirs("c")];
    expect(countAppended(messages, "a")).toBe(2);
    expect(countAppended(messages, "c")).toBe(0);
    expect(countAppended(messages, "gone")).toBe(0);
    expect(countAppended(messages, undefined)).toBe(0);
  });

  it("splits an avatar stack into visible members and an overflow count", () => {
    expect(splitAvatarStack(["a", "b", "c", "d", "e"], 3)).toEqual({ visible: ["a", "b", "c"], overflow: 2 });
    expect(splitAvatarStack(["a", "b"], 3)).toEqual({ visible: ["a", "b"], overflow: 0 });
    expect(splitAvatarStack(["a", "b"], 0)).toEqual({ visible: [], overflow: 2 });
  });
});
