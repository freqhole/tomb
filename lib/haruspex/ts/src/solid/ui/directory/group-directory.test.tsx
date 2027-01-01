// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import type { GroupDirectoryView } from "../../../panel/view-models/group-directory.js";
import { GroupDirectory } from "./group-directory.jsx";

it("searches visible entries and clears them when the host withdraws directory access", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const [entries, setEntries] = createSignal<GroupDirectoryView["entries"]>({
    people: [{ id: "rollo", name: "rollo", initials: "r", tone: "blue", description: "collector" }],
    apps: [{ name: "playlistz", kind: "app", version: "1.0.0", namespaces: ["org.freqhole.playlists"], notice: { kind: "ok" } }],
  });
  const dispose = render(() => <GroupDirectory model={{ group: { name: "record club" }, visibility: "members", membership: false, entries: entries() }}
    onLeave={vi.fn()} />, host);
  try {
    const search = host.querySelector("input")!;
    search.value = "  FREQHOLE ";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(host.textContent).toContain("playlistz");
    expect(host.textContent).not.toContain("rollo");
    search.value = "absent";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(host.querySelector('[role="status"]')?.textContent).toBe("no matching people or apps.");
    setEntries(undefined);
    expect(host.querySelector("input")).toBeNull();
    expect(host.textContent).toContain("this directory is not visible to you.");
    expect(host.textContent).not.toContain("playlistz");
  } finally {
    dispose();
    host.remove();
  }
});
