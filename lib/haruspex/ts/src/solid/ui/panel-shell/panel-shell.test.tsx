// @vitest-environment jsdom

import type { JSX } from "solid-js";
import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import { PanelPopover } from "./panel-popover.jsx";
import { PanelToolbar } from "./panel-toolbar.jsx";

const me: PersonView = { id: "nancy", name: "nancy", initials: "N", tone: "pink", description: "" };
const noop = () => {};

function mountToolbar(requestCount: number, extra?: () => JSX.Element) {
  const host = document.createElement("div");
  const dispose = render(() => (
    <PanelToolbar
      me={me}
      presence="online"
      requestCount={requestCount}
      onRequests={noop}
      onProfile={noop}
      extra={extra?.()}
      translate={key => key}
    />
  ), host);
  return { host, dispose };
}

describe("panel shell", () => {
  it("draws only requests and profile by default and renders the extra slot when given", () => {
    const plain = mountToolbar(0);
    const withExtra = mountToolbar(0, () => <button type="button">notes</button>);
    try {
      expect(plain.host.querySelectorAll("button")).toHaveLength(2);
      expect(plain.host.querySelector(".hx-panel-toolbar__extra")).toBeNull();
      const buttons = withExtra.host.querySelectorAll("button");
      expect(buttons).toHaveLength(3);
      expect(buttons[1]?.textContent).toBe("notes");
    } finally {
      plain.dispose();
      withExtra.dispose();
    }
  });

  it("hides the request badge at zero and caps it above 99", () => {
    const empty = mountToolbar(0);
    const many = mountToolbar(150);
    try {
      expect(empty.host.querySelector(".hx-panel-toolbar__badge")).toBeNull();
      expect(many.host.querySelector(".hx-panel-toolbar__badge")?.textContent).toBe("99+");
      expect(many.host.querySelector('[aria-label^="requests"]')?.getAttribute("aria-label")).toContain("150");
    } finally {
      empty.dispose();
      many.dispose();
    }
  });

  it("reports tab clicks and pins the primary action after the body", () => {
    const onSelect = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const dispose = render(() => (
      <PanelPopover
        ariaLabel="panel"
        tabs={[{ id: "friends", label: "friends", count: 3 }, { id: "requests", label: "requests" }]}
        selected="friends"
        onSelect={onSelect}
        primaryAction={<button type="button">add friend</button>}
      >
        <p>body</p>
      </PanelPopover>
    ), host);
    try {
      const tabs = host.querySelectorAll<HTMLButtonElement>('[role="tab"]');
      expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
      tabs[1]?.click();
      expect(onSelect).toHaveBeenCalledWith("requests");
      const body = host.querySelector('[role="tabpanel"]');
      expect(body?.nextElementSibling?.textContent).toBe("add friend");
    } finally {
      dispose();
      host.remove();
    }
  });
});
