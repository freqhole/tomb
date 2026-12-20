// @vitest-environment jsdom

import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import { InboxPanel } from "./panel.js";

describe("InboxPanel", () => {
  it("renders a known accept action and an unknown-kind fallback", async () => {
    const action = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const dispose = render(() => (
      <InboxPanel
        initialTab="requests"
        onAction={action}
        input={{
          requests: [
            { id: "known-1", title: "friend request", kind: "friend-request", safe: true, action: "accept" },
            { id: "unknown-1", title: "future app item", kind: "app:future", safe: false },
          ],
        }}
      />
    ), host);

    expect(host.textContent).toContain("friend request");
    expect(host.textContent).toContain("future app item");
    const buttons = Array.from(host.querySelectorAll("button"));
    const accept = buttons.find(button => button.textContent === "accept");
    expect(accept).toBeDefined();
    accept?.click();
    await Promise.resolve();
    expect(action).toHaveBeenCalledWith("known-1", "accept");
    expect(buttons.filter(button => button.textContent === "open").length).toBe(0);
    dispose();
  });
});
