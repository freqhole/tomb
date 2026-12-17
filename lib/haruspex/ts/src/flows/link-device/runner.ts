export type LinkDeviceMode = "login" | "register";
export type LinkDeviceStage = "checking" | "form" | "busy" | "linking" | "success" | "error";

export interface LinkDeviceState {
  mode: LinkDeviceMode;
  stage: LinkDeviceStage;
  errorMsg: string | null;
  linkedNodeId: string | null;
  localNodeId: string | null;
  busyLabel: string;
}

export interface LinkDeviceFlowDeps {
  whoami(): Promise<boolean>;
  linkNode(nodeId: string): Promise<void>;
  login(username?: string): Promise<{ success: boolean; error?: string }>;
  register(username: string, inviteCode: string): Promise<{ success: boolean; error?: string }>;
  localNodeId(): string | null;
}

export interface LinkDeviceFlowOptions {
  linkNodeId?: string;
  initialStage?: LinkDeviceStage;
}

export interface LinkDeviceFlow {
  state(): LinkDeviceState;
  subscribe(listener: (state: LinkDeviceState) => void): () => void;
  setMode(mode: LinkDeviceMode): void;
  checkExistingAuth(): Promise<void>;
  submit(username: string, inviteCode: string): Promise<void>;
  retry(): void;
}

export function createLinkDeviceFlow(
  deps: LinkDeviceFlowDeps,
  options: LinkDeviceFlowOptions = {},
): LinkDeviceFlow {
  let current: LinkDeviceState = {
    mode: "login",
    stage: options.initialStage ?? "checking",
    errorMsg: null,
    linkedNodeId: null,
    localNodeId: null,
    busyLabel: "checking authentication...",
  };
  const listeners = new Set<(state: LinkDeviceState) => void>();

  function update(patch: Partial<LinkDeviceState>): void {
    current = { ...current, ...patch };
    for (const listener of listeners) listener(current);
  }

  async function finishAuthentication(): Promise<void> {
    if (!options.linkNodeId) {
      update({ stage: "success", localNodeId: deps.localNodeId() });
      return;
    }

    update({ stage: "linking", busyLabel: "linking device..." });
    try {
      await deps.linkNode(options.linkNodeId);
      update({
        stage: "success",
        linkedNodeId: options.linkNodeId,
        localNodeId: deps.localNodeId(),
      });
    } catch (error) {
      update({
        stage: "error",
        errorMsg: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    state: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setMode(mode) {
      update({ mode });
    },
    async checkExistingAuth() {
      try {
        if (await deps.whoami()) {
          await finishAuthentication();
          return;
        }
      } catch {
        // an unavailable or unauthenticated whoami leaves the sign-in form available
      }
      update({ stage: "form" });
    },
    async submit(username, inviteCode) {
      const trimmedUsername = username.trim() || undefined;
      const trimmedInviteCode = inviteCode.trim();
      if (current.mode === "register" && !trimmedUsername) {
        update({ errorMsg: "username is required for registration" });
        return;
      }
      if (current.mode === "register" && !trimmedInviteCode) {
        update({ errorMsg: "invite code is required" });
        return;
      }

      update({
        stage: "busy",
        busyLabel: current.mode === "register" ? "registering passkey..." : "authenticating...",
        errorMsg: null,
      });
      try {
        const result =
          current.mode === "register"
            ? await deps.register(trimmedUsername!, trimmedInviteCode)
            : await deps.login(trimmedUsername);
        if (!result.success) {
          update({ stage: "error", errorMsg: result.error ?? "passkey authentication failed" });
          return;
        }
        await finishAuthentication();
      } catch (error) {
        update({
          stage: "error",
          errorMsg: error instanceof Error ? error.message : "authentication failed",
        });
      }
    },
    retry() {
      update({ stage: "form", errorMsg: null });
    },
  };
}
