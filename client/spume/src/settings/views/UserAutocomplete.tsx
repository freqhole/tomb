// user autocomplete for the remote admin view.
//
// ported from client/charnel/src/components/UserAutocomplete.tsx, styled
// with tailwind + css vars to match the rest of spume settings.
//
// loads users via the (untyped) `users_list` admin command and lets the
// caller pick an existing user or type a new username. parent gets a
// `UserSelection` describing whether it's an existing user (with id and
// current role) or a new one (with the chosen default role).

import { createEffect, onCleanup, For, Show } from "solid-js";
import { adminUserOps, type AdminDispatch } from "@freqhole/haruspex/admin";
import { createUserAutocomplete, type UserSelection } from "@freqhole/haruspex/solid";
import { adminRawDispatch } from "../../app/api/adminClient";
import type { Remote } from "../../app/services/storage/schemas/remote";

export type { UserSelection };

interface UserAutocompleteProps {
  remote: Remote;
  /** initial username to prefill (e.g. the knock's proposed username) */
  initialValue?: string;
  /** called whenever the input changes or an option is picked */
  onSelect: (selection: UserSelection | null) => void;
  /** role applied to newly-created users (existing users keep their role) */
  defaultRole?: string;
  placeholder?: string;
  disabled?: boolean;
}

export function UserAutocomplete(props: UserAutocompleteProps) {
  const dispatch: AdminDispatch = {
    dispatchOrThrow: (command, args) => adminRawDispatch(props.remote, command, args),
  };
  const {
    inputValue,
    filtered: filteredUsers,
    isOpen,
    setIsOpen,
    selected: selectedUser,
    loading,
    loadError,
    showCreateNew,
    onInput: handleInputChange,
    selectUser: handleSelectUser,
    selectCreateNew: handleSelectCreateNew,
  } = createUserAutocomplete({
    loadUsers: () => adminUserOps(dispatch).listUsers(),
    initialValue: props.initialValue,
    defaultRole: () => props.defaultRole,
    onSelect: (selection) => props.onSelect(selection),
  });
  let containerRef: HTMLDivElement | undefined;

  const handleClickOutside = (e: MouseEvent) => {
    if (containerRef && !containerRef.contains(e.target as Node)) {
      setIsOpen(false);
    }
  };

  createEffect(() => {
    if (isOpen()) {
      document.addEventListener("mousedown", handleClickOutside);
    } else {
      document.removeEventListener("mousedown", handleClickOutside);
    }
  });

  onCleanup(() => {
    document.removeEventListener("mousedown", handleClickOutside);
  });

  return (
    <div class="relative" ref={containerRef}>
      <div class="flex items-center gap-2">
        <input
          type="text"
          value={inputValue()}
          onInput={(e) => handleInputChange(e.currentTarget.value)}
          onFocus={() => setIsOpen(true)}
          placeholder={props.placeholder ?? "search or type username..."}
          disabled={props.disabled}
          autocomplete="off"
          class="flex-1 text-xs px-2 py-1 rounded border border-[var(--color-border-subtle)] bg-[var(--color-bg-tertiary)] text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-accent-500)] disabled:opacity-50"
        />
        <Show when={selectedUser()}>
          <span class="text-[10px] px-1.5 py-0.5 rounded bg-[var(--color-accent-500)]/20 text-[var(--color-accent-400)] whitespace-nowrap">
            {selectedUser()!.role}
          </span>
        </Show>
      </div>

      <Show when={loadError()}>
        <div class="mt-1 text-[10px] text-red-400">users load failed: {loadError()}</div>
      </Show>

      <Show
        when={
          isOpen() &&
          !props.disabled &&
          (filteredUsers().length > 0 || showCreateNew() || loading())
        }
      >
        <div class="absolute left-0 right-0 top-full mt-1 z-10 max-h-56 overflow-y-auto rounded-md border border-[var(--color-border-default)] bg-[var(--color-bg-elevated)] shadow-lg">
          <Show when={showCreateNew()}>
            <button
              type="button"
              class="w-full text-left px-2 py-1.5 text-xs hover:bg-[var(--color-bg-secondary)] text-[var(--color-accent-400)] border-b border-[var(--color-border-subtle)]"
              onClick={handleSelectCreateNew}
            >
              <span class="text-[var(--color-text-muted)]">create new:</span> {inputValue().trim()}
            </button>
          </Show>
          <Show when={loading()}>
            <div class="px-2 py-1.5 text-xs text-[var(--color-text-muted)]">loading...</div>
          </Show>
          <For each={filteredUsers()}>
            {(user) => (
              <button
                type="button"
                class="w-full text-left px-2 py-1.5 text-xs hover:bg-[var(--color-bg-secondary)] flex items-center justify-between gap-2"
                classList={{
                  "bg-[var(--color-bg-secondary)]": selectedUser()?.id === user.id,
                }}
                onClick={() => handleSelectUser(user)}
              >
                <span class="text-[var(--color-text-primary)]">{user.username}</span>
                <span class="text-[10px] px-1.5 py-0.5 rounded bg-[var(--color-bg-tertiary)] text-[var(--color-text-muted)]">
                  {user.role}
                </span>
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}
