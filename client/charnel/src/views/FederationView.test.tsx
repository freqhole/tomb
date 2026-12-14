// @vitest-environment jsdom

import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import FederationView from "./FederationView";

const admin = vi.hoisted(() => ({ dispatchOrThrow: vi.fn() }));
vi.mock("../admin/context", () => ({
  useAdminTransport: () => ({
    current: () => ({ kind: "remote", peerAddr: "peer" }),
    isRemote: () => true,
    ...admin,
  }),
}));
vi.mock("../components/QrCodeDisplay", () => ({ QrCodeDisplay: () => null }));

let dispose: (() => void) | undefined;
let host: HTMLDivElement;

async function flush() {
  for (let i = 0; i < 15; i++) await Promise.resolve();
}

afterEach(() => {
  dispose?.();
  host?.remove();
  admin.dispatchOrThrow.mockReset();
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
    user_id: undefined,
  });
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
