// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import UsersView from "./UsersView";

const transport = vi.hoisted(() => ({ dispatch: vi.fn() }));
const [target, setTarget] = createSignal<{ kind: "local" | "remote"; peerAddr?: string }>({
  kind: "local",
});
vi.mock("../admin/context", () => ({ useAdminTransport: () => ({ current: target }) }));
vi.mock("../admin/transport", () => ({ dispatchOrThrow: transport.dispatch }));

let dispose: (() => void) | undefined;
let host: HTMLDivElement;

async function flush() {
  for (let i = 0; i < 15; i++) await Promise.resolve();
}

function button(text: string): HTMLButtonElement {
  const found = [...host.querySelectorAll("button")].find(
    (item) => item.textContent?.trim() === text,
  );
  if (!found) throw new Error(`button not found: ${text}`);
  return found;
}

async function mount() {
  transport.dispatch.mockImplementation(async (command: string) => {
    if (command === "users_list")
      return [{ id: "alice", username: "alice", role: "member", created_at: 1 }];
    if (command === "peers_list_all" || command === "knocks_list_all" || command === "invites_list")
      return [];
    return {};
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <UsersView />, host);
  await flush();
}

afterEach(() => {
  dispose?.();
  host?.remove();
  setTarget({ kind: "local" });
  transport.dispatch.mockReset();
});

describe("users view", () => {
  it("loads users and delegates confirmed deletion to the selected target", async () => {
    await mount();
    expect(host.textContent).toContain("alice");
    button("delete").click();
    expect(host.textContent).toContain('delete user "alice"');
    const deletes = [...host.querySelectorAll("button")].filter(
      (item) => item.textContent?.trim() === "delete",
    );
    deletes[deletes.length - 1].click();
    await flush();
    expect(transport.dispatch).toHaveBeenCalledWith(
      "users_delete",
      { user_id: "alice" },
      { kind: "local" },
    );
    expect(
      transport.dispatch.mock.calls.filter(([command]) => command === "users_list"),
    ).toHaveLength(2);
  });

  it("cancels a pending confirmation when the target changes", async () => {
    await mount();
    button("delete").click();
    setTarget({ kind: "remote", peerAddr: "peer-b" });
    await flush();
    expect(host.textContent).not.toContain('delete user "alice"');
    expect(transport.dispatch).not.toHaveBeenCalledWith(
      "users_delete",
      expect.anything(),
      expect.anything(),
    );
    expect(transport.dispatch).toHaveBeenCalledWith(
      "users_list",
      { include_deleted: true },
      { kind: "remote", peerAddr: "peer-b" },
    );
  });

  it("does not apply an accepted confirmation to a newly selected target", async () => {
    await mount();
    button("delete").click();
    const deletes = [...host.querySelectorAll("button")].filter(
      (item) => item.textContent?.trim() === "delete",
    );
    deletes[deletes.length - 1].click();
    setTarget({ kind: "remote", peerAddr: "peer-b" });
    await flush();
    expect(transport.dispatch).not.toHaveBeenCalledWith(
      "users_delete",
      expect.anything(),
      expect.anything(),
    );
  });
});
