// @vitest-environment jsdom

import type { JSX } from "solid-js";
import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import { OutboxGroup } from "./outbox-group.jsx";
import { RequestBox } from "./request-box.jsx";
import { RequestItem, type RequestItemView } from "./request-item.jsx";

const sluggo: PersonView = { id: "sluggo", name: "sluggo", initials: "S", tone: "violet", description: "music" };
const translate = (key: string) => `t:${key}`;

function request(overrides: Partial<RequestItemView>): RequestItemView {
  return {
    id: "r1", direction: "incoming", title: "friend request", tile: { initials: "S", tone: "violet" },
    person: sluggo, ageLabel: "2d ago", at: "2026-12-18T10:00:00Z", status: "pending", ...overrides,
  };
}

function mount(view: () => JSX.Element) {
  const host = document.createElement("div");
  document.body.append(host);
  const stop = render(view, host);
  return { host, dispose: () => { stop(); host.remove(); } };
}

const buttonTexts = (host: HTMLElement) => Array.from(host.querySelectorAll("button"), button => button.textContent);

describe("request box", () => {
  it("exposes the status for the accent bar and routes incoming answers", () => {
    const onAction = vi.fn();
    const { host, dispose } = mount(() => <RequestItem item={request({ relayed: true })} translate={translate} onAction={onAction} />);
    try {
      expect(host.querySelector(".hx-request-item")?.getAttribute("data-status")).toBe("pending");
      expect(host.querySelector("time")?.getAttribute("datetime")).toBe("2026-12-18T10:00:00Z");
      expect(host.textContent).toContain("t:relayed");
      const [accept, decline] = Array.from(host.querySelectorAll("button"));
      accept.click();
      decline.click();
      expect(onAction.mock.calls).toEqual([["accept", "r1"], ["decline", "r1"]]);
    } finally {
      dispose();
    }
  });

  it("offers resend and dismiss for an expired outgoing request", () => {
    const onAction = vi.fn();
    const { host, dispose } = mount(() => (
      <RequestItem item={request({ direction: "outgoing", status: "expired", ageLabel: "106d ago" })} translate={translate} onAction={onAction} />
    ));
    try {
      expect(host.textContent).toContain("t:expired");
      expect(host.textContent).not.toContain("t:sending");
      expect(buttonTexts(host)).toEqual(["t:resend", "t:dismiss"]);
      host.querySelector("button")!.click();
      expect(onAction).toHaveBeenCalledWith("resend", "r1");
    } finally {
      dispose();
    }
  });

  it("shows the outbox group label and count as separate elements", () => {
    const { host, dispose } = mount(() => (
      <OutboxGroup label="waiting for a response" count={2} classes={{ label: "test-label", count: "test-count" }}><span>a</span><span>b</span></OutboxGroup>
    ));
    try {
      expect(host.querySelector(".test-label")?.textContent).toBe("waiting for a response");
      expect(host.querySelector(".hx-outbox-group__count.test-count")?.textContent).toBe("(2)");
      expect(host.querySelectorAll("li")).toHaveLength(2);
    } finally {
      dispose();
    }
  });

  it("puts the inbox count in its tab", () => {
    const { host, dispose } = mount(() => (
      <RequestBox
        selected="inbox"
        inbox={[request({})]}
        outboxGroups={[]}
        inboxCount={3}
        showResolved={false}
        translate={translate}
        onSelect={vi.fn()}
        onToggleResolved={vi.fn()}
        onClearAll={vi.fn()}
        onAction={vi.fn()}
      />
    ));
    try {
      const tabs = Array.from(host.querySelectorAll('[role="tab"]'), tab => tab.textContent);
      expect(tabs).toEqual(["t:inbox (3)", "t:outbox"]);
      expect(host.querySelectorAll(".hx-request-item")).toHaveLength(1);
    } finally {
      dispose();
    }
  });
});
