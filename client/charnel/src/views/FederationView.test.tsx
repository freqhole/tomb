// @vitest-environment jsdom

import { render } from "solid-js/web";
import { createSignal } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import FederationView from "./FederationView";

const admin = vi.hoisted(() => ({ dispatchOrThrow: vi.fn(), current: vi.fn() }));
vi.mock("../admin/context", () => ({
  useAdminTransport: () => ({
    current: () => admin.current(),
    isRemote: () => true,
    dispatchOrThrow: admin.dispatchOrThrow,
  }),
}));
vi.mock("../components/QrCodeDisplay", () => ({ QrCodeDisplay: () => null }));

const [currentTarget, setCurrentTarget] = createSignal({
  kind: "remote" as const,
  peerAddr: "peer",
});
admin.current.mockImplementation(currentTarget);

let dispose: (() => void) | undefined;
let host: HTMLDivElement;

async function flush() {
  for (let i = 0; i < 15; i++) await Promise.resolve();
}

afterEach(() => {
  dispose?.();
  host?.remove();
  admin.dispatchOrThrow.mockReset();
  setCurrentTarget({ kind: "remote", peerAddr: "peer" });
  admin.current.mockImplementation(currentTarget);
});

it("defaults a new account to viewer but sends the role chosen by the admin", async () => {
  const knock = {
    id: "knock-1",
    node_id: "peer-1",
    username: "alice",
    message: "",
    status: "pending",
    created_at: 1,
    processed_at: null,
    processed_by: null,
  };
  admin.dispatchOrThrow.mockImplementation(async (command: string) => {
    if (command === "knocks_list" || command === "knocks_list_all") return [knock];
    if (command === "peers_list_all" || command === "users_list") return [];
    return {};
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <FederationView />, host);
  await flush();

  const accept = [...host.querySelectorAll("button")].find(
    (button) => button.textContent === "accept",
  );
  expect(accept).toBeDefined();
  accept!.click();
  await flush();
  const role = host.querySelector<HTMLSelectElement>(".knock-accept-form select")!;
  expect(role.value).toBe("viewer");
  role.value = "member";
  role.dispatchEvent(new Event("change", { bubbles: true }));
  const confirm = [...host.querySelectorAll("button")].find(
    (button) => button.textContent === "confirm",
  );
  confirm!.click();
  await flush();

  expect(admin.dispatchOrThrow).toHaveBeenCalledWith("knocks_accept", {
    knock_id: "knock-1",
    username: "alice",
    role: "member",
    user_id: null,
  });
});

it("keeps a processed knock message visible on its peer row", async () => {
  const peer = {
    user_id: "alice-id",
    node_id: "peer-1",
    instance_name: null,
    created_at: 1,
    last_seen_at: null,
    username: "alice",
    role: "viewer",
    deleted_at: null,
    user_deleted_at: null,
  };
  const processedKnocks = [
    {
      id: "knock-old",
      node_id: "peer-1",
      username: "alice",
      message: "older join request message",
      status: "rejected",
      created_at: 1,
      processed_at: 2,
      processed_by: "admin",
    },
    {
      id: "knock-processed",
      node_id: "peer-1",
      username: "alice",
      message: "please let my music server connect",
      status: "accepted",
      created_at: 3,
      processed_at: 4,
      processed_by: "admin",
    },
  ];
  admin.dispatchOrThrow.mockImplementation(async (command: string) => {
    if (command === "knocks_list") return [];
    if (command === "knocks_list_all") return processedKnocks;
    if (command === "peers_list_all") return [peer];
    if (command === "users_list") return [];
    return {};
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <FederationView />, host);
  await flush();

  const peerRow = host.querySelector(".peer-item")?.textContent ?? "";
  expect(peerRow).toContain("please let my music server connect");
  expect(peerRow).not.toContain("older join request message");
});

it("refreshes the pending inbox when the active admin target changes", async () => {
  const [target, setTarget] = createSignal({ kind: "remote" as const, peerAddr: "peer-a" });
  admin.current.mockImplementation(target);
  const knockFor = (id: string, username: string) => ({
    id,
    node_id: `${id}-node`,
    username,
    message: "",
    status: "pending",
    created_at: 1,
    processed_at: null,
    processed_by: null,
  });
  admin.dispatchOrThrow.mockImplementation(async (command: string) => {
    if (command === "knocks_list") {
      return target().peerAddr === "peer-a"
        ? [knockFor("knock-a", "alice")]
        : [knockFor("knock-b", "bob")];
    }
    if (command === "knocks_list_all") return [];
    if (command === "peers_list_all" || command === "users_list") return [];
    return {};
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <FederationView />, host);
  await flush();
  expect(host.textContent).toContain("alice");
  expect(host.textContent).not.toContain("bob");

  setTarget({ kind: "remote", peerAddr: "peer-b" });
  await flush();

  expect(host.textContent).toContain("bob");
  expect(host.textContent).not.toContain("alice");
  expect(
    admin.dispatchOrThrow.mock.calls.filter(([command]) => command === "knocks_list"),
  ).toHaveLength(2);
});

it("links a selected existing account without changing its role", async () => {
  const knock = {
    id: "knock-2",
    node_id: "peer-2",
    username: "alice",
    message: "",
    status: "pending",
    created_at: 1,
    processed_at: null,
    processed_by: null,
  };
  admin.dispatchOrThrow.mockImplementation(async (command: string) => {
    if (command === "knocks_list" || command === "knocks_list_all") return [knock];
    if (command === "users_list") return [{ id: "alice-id", username: "alice", role: "member" }];
    if (command === "peers_list_all") return [];
    return {};
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <FederationView />, host);
  await flush();
  [...host.querySelectorAll("button")].find((button) => button.textContent === "accept")!.click();
  await flush();

  const role = host.querySelector<HTMLSelectElement>(".knock-accept-form select")!;
  expect(role.value).toBe("viewer");
  const input = host.querySelector<HTMLInputElement>(".knock-accept-form input")!;
  input.dispatchEvent(new FocusEvent("focus"));
  host.querySelector<HTMLElement>(".user-autocomplete-option")!.click();
  expect(role.disabled).toBe(true);
  expect(role.value).toBe("member");
  [...host.querySelectorAll("button")].find((button) => button.textContent === "confirm")!.click();
  await flush();

  expect(admin.dispatchOrThrow).toHaveBeenCalledWith("knocks_accept", {
    knock_id: "knock-2",
    username: "alice",
    role: "member",
    user_id: "alice-id",
  });
});
