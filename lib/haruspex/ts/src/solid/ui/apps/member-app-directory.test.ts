import { createRoot } from "solid-js";
import { describe, expect, it } from "vitest";
import type { InboxEntry, PeerInbox } from "../../../inbox/read-model/contracts.js";
import { cast } from "../../../testing/peer/cast.js";
import { createMemberAppDirectory, memberAppRowId } from "./member-app-directory.js";

describe("createMemberAppDirectory", () => {
  it("shows an app-added notice as one member row and follows its read state", () => {
    const by = { id: cast.nancy.key, name: "nancy", initials: "N", tone: "teal" as const, description: "" };
    const row = { id: "n1", kind: "app-added", app: "wall", from: by, createdAt: 5, state: "unread" } as unknown as InboxEntry;
    let rows = [row, { ...row, id: "n2" }];
    const listeners = new Set<() => void>();
    const inbox = {
      list: () => ({ items: () => rows, subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); } }),
    } as unknown as PeerInbox;
    createRoot(dispose => {
      const directory = createMemberAppDirectory(() => ({ access: undefined, friendHostedApps: {} }), { inbox },
        () => "nancy", async () => true);
      expect(directory.apps).toEqual([{
        id: memberAppRowId(cast.nancy.key, "wall"), name: "wall", authority: "nancy", access: "member",
        added: { by, at: 5, unread: true },
      }]);
      rows = [{ ...row, state: "read" }];
      for (const listener of listeners) listener();
      expect(directory.apps[0]?.added?.unread).toBe(false);
      dispose();
    });
  });
});
