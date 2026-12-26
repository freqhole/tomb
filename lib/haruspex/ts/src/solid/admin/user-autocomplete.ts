import { createEffect, createMemo, createSignal, onMount } from "solid-js";

export interface UserAutocompleteUser {
  id: string;
  username: string;
  role: string;
}

export interface UserSelection {
  id?: string;
  username: string;
  role: string;
  isExisting: boolean;
}

export interface UserAutocompleteOptions {
  loadUsers(): Promise<UserAutocompleteUser[]>;
  initialValue?: string;
  defaultRole?: string | (() => string | undefined);
  onSelect(selection: UserSelection | null): void;
}

export function createUserAutocomplete(options: UserAutocompleteOptions) {
  const defaultRole = () =>
    (typeof options.defaultRole === "function" ? options.defaultRole() : options.defaultRole) ??
    "viewer";
  const [inputValue, setInputValue] = createSignal(options.initialValue ?? "");
  const [users, setUsers] = createSignal<UserAutocompleteUser[]>([]);
  const [isOpen, setIsOpen] = createSignal(false);
  const [selected, setSelected] = createSignal<UserAutocompleteUser | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [loadError, setLoadError] = createSignal<string | null>(null);

  async function reload(): Promise<void> {
    setLoading(true);
    setLoadError(null);
    try {
      setUsers(await options.loadUsers());
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  }

  onMount(() => {
    void reload();
  });

  let matchedInitial = false;
  createEffect(() => {
    const list = users();
    if (matchedInitial || list.length === 0) return;
    matchedInitial = true;
    const initial = options.initialValue;
    if (!initial) return;
    const match = list.find((user) => user.username.toLowerCase() === initial.toLowerCase());
    if (!match) return;
    setSelected(match);
    options.onSelect({
      id: match.id,
      username: match.username,
      role: match.role,
      isExisting: true,
    });
  });

  const filtered = createMemo(() => {
    const search = inputValue().toLowerCase().trim();
    if (!search) return users();
    return users().filter((user) => user.username.toLowerCase().includes(search));
  });

  const showCreateNew = createMemo(() => {
    const value = inputValue().trim();
    if (!value) return false;
    return !users().some((user) => user.username.toLowerCase() === value.toLowerCase());
  });

  function onInput(value: string): void {
    setInputValue(value);
    setIsOpen(true);
    const trimmed = value.trim();
    const match = users().find((user) => user.username.toLowerCase() === trimmed.toLowerCase());
    if (match) {
      setSelected(match);
      options.onSelect({
        id: match.id,
        username: match.username,
        role: match.role,
        isExisting: true,
      });
    } else {
      setSelected(null);
      options.onSelect(
        trimmed
          ? {
              username: trimmed,
              role: defaultRole(),
              isExisting: false,
            }
          : null,
      );
    }
  }

  function selectUser(user: UserAutocompleteUser): void {
    setInputValue(user.username);
    setSelected(user);
    setIsOpen(false);
    options.onSelect({
      id: user.id,
      username: user.username,
      role: user.role,
      isExisting: true,
    });
  }

  function selectCreateNew(): void {
    const username = inputValue().trim();
    setSelected(null);
    setIsOpen(false);
    options.onSelect({
      username,
      role: defaultRole(),
      isExisting: false,
    });
  }

  return {
    inputValue,
    users,
    filtered,
    isOpen,
    setIsOpen,
    selected,
    loading,
    loadError,
    showCreateNew,
    onInput,
    selectUser,
    selectCreateNew,
    reload,
  };
}
