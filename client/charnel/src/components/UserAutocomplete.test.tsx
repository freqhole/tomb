// @vitest-environment jsdom

import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import { UserAutocomplete } from "./UserAutocomplete";

const admin = vi.hoisted(() => ({
  dispatchOrThrow: vi.fn(),
}));
vi.mock("../admin/context", () => ({
  useAdminTransport: () => ({ current: () => ({ kind: "local" }), ...admin }),
}));

let dispose: (() => void) | undefined;
let host: HTMLDivElement;

afterEach(() => {
  dispose?.();
  host?.remove();
  admin.dispatchOrThrow.mockReset();
});

it("requires selecting an existing account rather than matching the requested username", async () => {
  admin.dispatchOrThrow.mockResolvedValue([{ id: "alice-id", username: "alice", role: "member" }]);
  const onSelect = vi.fn();
  host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(
    () => <UserAutocomplete initialValue="alice" requireExplicitSelection onSelect={onSelect} />,
    host,
  );
  for (let i = 0; i < 5; i++) await Promise.resolve();
  expect(onSelect).not.toHaveBeenCalled();

  const input = host.querySelector("input")!;
  input.value = "alice";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  expect(onSelect).toHaveBeenLastCalledWith({
    username: "alice",
    role: "viewer",
    isExisting: false,
  });
  const option = host.querySelector<HTMLElement>(".user-autocomplete-option")!;
  expect(option.textContent).toContain("alice");
  option.click();
  expect(onSelect).toHaveBeenLastCalledWith({
    id: "alice-id",
    username: "alice",
    role: "member",
    isExisting: true,
  });
});

it("keeps automatic matching for callers that do not require explicit selection", async () => {
  admin.dispatchOrThrow.mockResolvedValue([{ id: "alice-id", username: "alice", role: "member" }]);
  const onSelect = vi.fn();
  host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <UserAutocomplete initialValue="alice" onSelect={onSelect} />, host);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  expect(onSelect).toHaveBeenLastCalledWith({
    id: "alice-id",
    username: "alice",
    role: "member",
    isExisting: true,
  });
});
