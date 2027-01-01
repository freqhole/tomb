// @vitest-environment jsdom

import { expect, it, vi } from "vitest";
import { setLogSink } from "../../../log.js";
import { shareFragment } from "../../../share/codec.js";
import { clearPendingInvite, readPendingInvite } from "./pending-invite.js";

it("reports storage failures without leaking the invite and strips the fragment", () => {
  const secret = "invite_secret_12345";
  const fragment = shareFragment({ kind: "invite", nodeId: "a".repeat(64), resourceId: "app:wall", code: secret });
  const oldUrl = location.href;
  const lines: string[] = [];
  setLogSink((_level, line) => lines.push(line));
  localStorage.setItem("haruspex.pending-invite", "previous invite");
  const save = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error(secret); });
  try {
    history.replaceState(null, "", `/setup${fragment}`);
    expect(readPendingInvite()?.text).toBe(fragment);
    expect(location.hash).toBe("");
    expect(localStorage.getItem("haruspex.pending-invite")).toBeNull();
    expect(lines).toEqual(expect.arrayContaining([
      expect.stringContaining(".save]"),
    ]));
    save.mockRestore();

    history.replaceState(null, "", "/setup");
    localStorage.setItem("haruspex.pending-invite", fragment);
    const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error(secret); });
    expect(readPendingInvite()).toBeUndefined();
    clearPendingInvite(fragment);
    read.mockRestore();
    const removeAgain = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => { throw new Error(secret); });
    clearPendingInvite(fragment);
    removeAgain.mockRestore();
    expect(lines).toEqual(expect.arrayContaining([
      expect.stringContaining(".read]"),
      expect.stringContaining(".clear-read]"),
      expect.stringContaining(".clear-remove]"),
    ]));
    expect(lines.join(" ")).not.toContain(secret);
    expect(lines.join(" ")).not.toContain(fragment);
  } finally {
    vi.restoreAllMocks();
    setLogSink(undefined);
    localStorage.removeItem("haruspex.pending-invite");
    history.replaceState(null, "", oldUrl);
  }
});

it("does not remove a newer invite stored by another tab", () => {
  const first = shareFragment({ kind: "invite", nodeId: "a".repeat(64), resourceId: "first", code: "first_invite_secret" });
  const second = shareFragment({ kind: "invite", nodeId: "a".repeat(64), resourceId: "second", code: "second_invite_secret" });
  try {
    localStorage.setItem("haruspex.pending-invite", second);
    clearPendingInvite(first);
    expect(localStorage.getItem("haruspex.pending-invite")).toBe(second);
  } finally {
    localStorage.removeItem("haruspex.pending-invite");
  }
});
