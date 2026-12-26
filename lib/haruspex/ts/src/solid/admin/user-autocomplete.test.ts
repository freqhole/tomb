import { createRoot } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import { createUserAutocomplete, type UserAutocompleteUser } from "./user-autocomplete.js";

const users: UserAutocompleteUser[] = [
  { id: "user-1", username: "alice", role: "member" },
  { id: "user-2", username: "alicia", role: "admin" },
];

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("createUserAutocomplete", () => {
  it("loads and filters users and selects an existing match", async () => {
    await createRoot(async (dispose) => {
      const onSelect = vi.fn();
      const state = createUserAutocomplete({
        loadUsers: async () => users,
        onSelect,
      });
      await flush();

      expect(state.users()).toEqual(users);
      state.onInput("alic");
      expect(state.filtered()).toEqual(users);
      state.onInput("alice");
      expect(state.selected()).toEqual(users[0]);
      expect(onSelect).toHaveBeenLastCalledWith({
        id: "user-1",
        username: "alice",
        role: "member",
        isExisting: true,
      });
      dispose();
    });
  });

  it("matches an initial username after loading", async () => {
    await createRoot(async (dispose) => {
      const onSelect = vi.fn();
      const state = createUserAutocomplete({
        loadUsers: async () => users,
        initialValue: "ALICE",
        onSelect,
      });
      await flush();

      expect(state.selected()).toEqual(users[0]);
      expect(onSelect).toHaveBeenCalledWith({
        id: "user-1",
        username: "alice",
        role: "member",
        isExisting: true,
      });
      dispose();
    });
  });

  it("emits a new-user selection or null as the input changes", async () => {
    await createRoot(async (dispose) => {
      const onSelect = vi.fn();
      let role = "member";
      const state = createUserAutocomplete({
        loadUsers: async () => users,
        defaultRole: () => role,
        onSelect,
      });
      await flush();

      role = "admin";
      state.onInput("  new user  ");
      expect(onSelect).toHaveBeenLastCalledWith({
        username: "new user",
        role: "admin",
        isExisting: false,
      });
      state.selectCreateNew();
      expect(state.isOpen()).toBe(false);
      expect(onSelect).toHaveBeenLastCalledWith({
        username: "new user",
        role: "admin",
        isExisting: false,
      });
      state.onInput(" ");
      expect(onSelect).toHaveBeenLastCalledWith(null);
      dispose();
    });
  });

  it("reports load failures and supports retrying", async () => {
    await createRoot(async (dispose) => {
      const loadUsers = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(users);
      const state = createUserAutocomplete({ loadUsers, onSelect: vi.fn() });
      await flush();

      expect(state.loadError()).toBe("offline");
      expect(state.loading()).toBe(false);
      await state.reload();
      expect(state.loadError()).toBeNull();
      expect(state.users()).toEqual(users);
      expect(loadUsers).toHaveBeenCalledTimes(2);
      dispose();
    });
  });
});
