import { describe, expect, it, vi } from "vitest";
import type { Notification } from "../inbox/read-model/contracts.js";
import { notificationSink } from "./notification-sink.js";

const item: Notification = {
  id: "1",
  entryId: "1",
  kind: "friend-request",
  urgency: "normal",
  title: { key: "inbox-notification-open" },
  body: { key: "inbox-summary-friend" },
  groupKey: "1",
  createdAt: 0,
  target: { kind: "friend-request", id: "request-1" },
};

describe("notificationSink", () => {
  it("translates the supplied title and body and preserves the target", () => {
    const show = vi.fn();
    notificationSink(show)(item);
    expect(show).toHaveBeenCalledWith("open notification", "friend request", item.target);
  });

  it("uses the already-redacted body and translates its parameters", () => {
    const show = vi.fn();
    const sink = notificationSink(show);
    sink({ ...item, body: { key: "inbox-notification-open" } });
    sink({ ...item, body: { key: "inbox-summary-share", values: { title: "album" } } });
    expect(show.mock.calls[0][1]).toBe("open notification");
    expect(show.mock.calls[1][1]).toContain("album");
  });

  it("maps chat notifications without adding private text and opens the thread route", () => {
    const show = vi.fn();
    const target = { kind: "chat-message", id: "thread" } as const;
    notificationSink(show)({ ...item, kind: "chat-message", target,
      title: { key: "inbox-notification-open" }, body: { key: "inbox-notification-open" } });
    expect(show).toHaveBeenCalledWith("open notification", "open notification", target);
  });
});
