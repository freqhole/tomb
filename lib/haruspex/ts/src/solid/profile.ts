import { createResource, createSignal } from "solid-js";

export interface WhoAmI {
  user_id: string;
  username: string;
  role: string;
}

export interface PasskeySummary {
  id: string;
  name?: string | null;
  created_at: number;
  last_used_at?: number | null;
}

export interface InviteCodeSummary {
  code: string;
  expires_at: number;
}

export interface ProfileResult<T> {
  success: boolean;
  data?: T;
  errors?: { error_type: string; detail: string }[];
  message?: string;
}

export interface ProfileClient {
  whoami(): Promise<ProfileResult<WhoAmI>>;
  listPasskeys(): Promise<ProfileResult<PasskeySummary[]>>;
  listOwnInvites(): Promise<ProfileResult<InviteCodeSummary[]>>;
  updateUsername(body: { username: string }): Promise<ProfileResult<WhoAmI>>;
  generateSelfAccountLink(): Promise<ProfileResult<InviteCodeSummary>>;
  revokeOwnInvite(body: { code: string }): Promise<ProfileResult<unknown>>;
  updatePasskeyName(body: {
    credential_id: string;
    name: string | null;
  }): Promise<ProfileResult<unknown>>;
  deletePasskey(body: { credential_id: string }): Promise<ProfileResult<unknown>>;
}

export interface ProfileHooks {
  onSuccess(message: string): void;
  onError(message: string): void;
}

export type AddPasskeyMode = "register" | "login" | null;

export interface AddPasskeyDeps {
  register(username: string, inviteCode: string): Promise<{ success: boolean; error?: string }>;
  generateInvite?(): Promise<ProfileResult<InviteCodeSummary>>;
  onRegistered(): void | Promise<void>;
  onSuccess?(message: string): void;
}

export function createAddPasskey(deps: AddPasskeyDeps) {
  const [mode, setMode] = createSignal<AddPasskeyMode>(null);
  const [username, setUsername] = createSignal("");
  const [inviteCode, setInviteCode] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  async function prepare(currentUsername: string): Promise<void> {
    if (!deps.generateInvite) {
      setError("invite generation is not available");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await deps.generateInvite();
      if (!result.success || !result.data) {
        setError("failed to generate invite code");
        return;
      }
      setUsername(currentUsername);
      setInviteCode(result.data.code);
      setMode("register");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "failed to generate invite code");
    } finally {
      setBusy(false);
    }
  }

  async function submit(): Promise<void> {
    const trimmedUsername = username().trim();
    const trimmedInviteCode = inviteCode().trim();
    if (!trimmedUsername) {
      setError("username is required");
      return;
    }
    if (!trimmedInviteCode) {
      setError("invite code is required");
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const result = await deps.register(trimmedUsername, trimmedInviteCode);
      if (!result.success) {
        setError(result.error ?? "passkey registration failed");
        return;
      }
      deps.onSuccess?.("passkey registered");
      setMode(null);
      setUsername("");
      setInviteCode("");
      await deps.onRegistered();
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "passkey registration failed",
      );
    } finally {
      setBusy(false);
    }
  }

  function cancel(): void {
    setMode(null);
    setUsername("");
    setInviteCode("");
    setError(null);
  }

  return {
    mode,
    setMode,
    username,
    setUsername,
    inviteCode,
    setInviteCode,
    busy,
    error,
    prepare,
    submit,
    cancel,
  };
}

export interface ProfileData {
  currentUser: WhoAmI | null;
  passkeys: PasskeySummary[];
}

function messageFromResult<T>(result: ProfileResult<T>, fallback: string): string {
  return result.errors?.[0]?.detail ?? result.message ?? fallback;
}

function messageFromError(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

export function createProfile(client: ProfileClient, hooks: ProfileHooks) {
  const [usernameInput, setUsernameInput] = createSignal("");
  const [usernameBusy, setUsernameBusy] = createSignal(false);
  const [usernameError, setUsernameError] = createSignal<string | null>(null);
  const [usernameEditing, setUsernameEditing] = createSignal(false);
  const [generatingInvite, setGeneratingInvite] = createSignal(false);
  const [inviteCodes, setInviteCodes] = createSignal<InviteCodeSummary[]>([]);
  const [revokingCode, setRevokingCode] = createSignal<string | null>(null);
  const [editingNameId, setEditingNameId] = createSignal<string | null>(null);
  const [nameInput, setNameInput] = createSignal("");
  const [nameBusy, setNameBusy] = createSignal(false);
  const [deleting, setDeleting] = createSignal<string | null>(null);

  async function loadResult<T>(
    request: () => Promise<ProfileResult<T>>,
    fallback: string,
  ): Promise<ProfileResult<T> | undefined> {
    try {
      const result = await request();
      if (!result.success) hooks.onError(messageFromResult(result, fallback));
      return result;
    } catch (error) {
      hooks.onError(messageFromError(error, fallback));
      return undefined;
    }
  }

  const [data, { refetch }] = createResource(async (): Promise<ProfileData> => {
    const [whoami, passkeys, invites] = await Promise.all([
      loadResult(() => client.whoami(), "failed to load profile"),
      loadResult(() => client.listPasskeys(), "failed to load passkeys"),
      loadResult(() => client.listOwnInvites(), "failed to load invite codes"),
    ]);
    const currentUser = whoami?.success && whoami.data ? whoami.data : null;
    const inviteList =
      invites?.success && Array.isArray(invites.data) ? invites.data : [];
    setInviteCodes(inviteList);
    if (currentUser?.username && !usernameEditing()) {
      setUsernameInput(currentUser.username);
    }
    return {
      currentUser,
      passkeys: passkeys?.success && passkeys.data ? passkeys.data : [],
    };
  });

  async function handleUpdateUsername(): Promise<void> {
    const newUsername = usernameInput().trim();
    if (!newUsername) {
      setUsernameError("username cannot be empty");
      return;
    }

    setUsernameBusy(true);
    setUsernameError(null);
    try {
      const result = await client.updateUsername({ username: newUsername });
      if (!result.success) {
        const duplicate = result.errors?.some(
          (error) => error.error_type === "user_already_exists",
        );
        const message = duplicate
          ? "ohey, that handle is already taken, choose a different username; or if you ask the admin nicely, they might be able to help."
          : messageFromResult(result, "failed to update username");
        setUsernameError(message);
        hooks.onError(message);
        return;
      }
      hooks.onSuccess("username updated");
      setUsernameEditing(false);
      await refetch();
    } catch (error) {
      const message = messageFromError(error, "failed to update username");
      setUsernameError(message);
      hooks.onError(message);
    } finally {
      setUsernameBusy(false);
    }
  }

  async function handleGenerateInvite(): Promise<void> {
    setGeneratingInvite(true);
    try {
      const result = await client.generateSelfAccountLink();
      if (!result.success || !result.data) {
        hooks.onError(messageFromResult(result, "failed to generate invite code"));
        return;
      }
      await refetch();
    } catch (error) {
      hooks.onError(messageFromError(error, "failed to generate invite code"));
    } finally {
      setGeneratingInvite(false);
    }
  }

  async function handleRevokeInvite(code: string): Promise<void> {
    setRevokingCode(code);
    try {
      const result = await client.revokeOwnInvite({ code });
      if (!result.success) {
        hooks.onError(messageFromResult(result, "failed to revoke code"));
        return;
      }
      await refetch();
    } catch (error) {
      hooks.onError(messageFromError(error, "revoke failed"));
    } finally {
      setRevokingCode(null);
    }
  }

  async function handleSavePasskeyName(credentialId: string): Promise<void> {
    setNameBusy(true);
    try {
      const name = nameInput().trim() || null;
      const result = await client.updatePasskeyName({ credential_id: credentialId, name });
      if (!result.success) {
        hooks.onError(messageFromResult(result, "failed to save name"));
        return;
      }
      setEditingNameId(null);
      await refetch();
    } catch (error) {
      hooks.onError(messageFromError(error, "failed to save name"));
    } finally {
      setNameBusy(false);
    }
  }

  async function handleDelete(credentialId: string): Promise<void> {
    setDeleting(credentialId);
    try {
      const result = await client.deletePasskey({ credential_id: credentialId });
      if (!result.success) {
        hooks.onError(messageFromResult(result, "failed to delete passkey"));
        return;
      }
      hooks.onSuccess("passkey deleted");
      await refetch();
    } catch (error) {
      hooks.onError(messageFromError(error, "delete failed"));
    } finally {
      setDeleting(null);
    }
  }

  return {
    usernameInput,
    setUsernameInput,
    usernameBusy,
    usernameError,
    setUsernameError,
    usernameEditing,
    setUsernameEditing,
    inviteCodes,
    generatingInvite,
    revokingCode,
    editingNameId,
    setEditingNameId,
    nameInput,
    setNameInput,
    nameBusy,
    deleting,
    data,
    refetch,
    handleUpdateUsername,
    handleGenerateInvite,
    handleRevokeInvite,
    handleSavePasskeyName,
    handleDelete,
  };
}
