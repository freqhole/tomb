// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { splitAvatarStack } from "../../people/member-avatar-stack.jsx";
import type { ChatMessage } from "../types.js";
import { countAppended, findUnreadDividerId, placeReadReceipts } from "./thread-logic.js";

const theirs = (id: string, readers?: ChatMessage["readers"]): ChatMessage => ({ id, direction: "theirs", sender: "sluggo", text: id, timeLabel: "6:00 pm", readers });
const own = (id: string, readers?: ChatMessage["readers"]): ChatMessage => ({ id, direction: "own", text: id, timeLabel: "6:00 pm", readers });

describe("thread logic", () => {
  it("puts the new line before the first message from someone else after the marker", () => {
    const messages = [theirs("a"), own("b"), own("c"), theirs("d"), theirs("e")];
    expect(findUnreadDividerId(messages, "a")).toBe("d");
    expect(findUnreadDividerId(messages, "d")).toBe("e");
    expect(findUnreadDividerId(messages, "e")).toBeUndefined();
    expect(findUnreadDividerId(messages, undefined)).toBeUndefined();
    expect(findUnreadDividerId(messages, "not loaded")).toBeUndefined();
  });

  it("shows each reader only on the latest message they have read", () => {
    const nancy = { id: "nancy", name: "nancy" };
    const sluggo = { id: "sluggo", name: "sluggo", accent: "pink" as const };
    const placed = placeReadReceipts([theirs("a", [nancy, sluggo]), own("b", [nancy]), theirs("c")]);
    expect(Object.fromEntries(placed)).toEqual({ a: [sluggo], b: [nancy] });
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
