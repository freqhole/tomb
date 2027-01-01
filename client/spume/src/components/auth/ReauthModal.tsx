// re-authentication modal for expired remote sessions
// presents the login-only WebAuthn flow for an existing remote

import { createReauthFlow } from "@freqhole/haruspex/solid";
import { Show } from "solid-js";
import { authenticate } from "../../app/services/remotes/authService";
import { Modal } from "../overlays/Modal";
import { AuthForm } from "./AuthForm";
import { Alert } from "../feedback/Alert";

export interface ReauthModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
  baseUrl: string;
  remoteName: string;
}

// modal that re-authenticates a user to an existing remote via WebAuthn login
export function ReauthModal(props: ReauthModalProps) {
  const flow = createReauthFlow({
    authenticate: (data) => authenticate(props.baseUrl, data),
    onSuccess: () => props.onSuccess(),
    onClose: () => props.onClose(),
    onError: (error) => console.error("re-authentication failed:", error),
  });

  return (
    <Modal isOpen={props.isOpen} onClose={flow.close} title={`sign in to ${props.remoteName}`}>
      <div class="space-y-4">
        <Show when={flow.error()}>
          <Alert variant="error">{flow.error()}</Alert>
        </Show>

        <p class="text-sm" style={{ color: "var(--color-text-secondary)" }}>
          your session has expired. sign in again to continue.
        </p>

        <AuthForm
          initialMode="login"
          onSubmit={flow.submit}
          loading={flow.isLoading()}
          error={undefined}
          showModeToggle={true}
          registrationRecovery={flow.registrationRecovery()}
          onRetryRegistration={flow.canRetryRegistration() ? flow.retryRegistration : undefined}
          onModeChange={flow.clearRecovery}
        />
      </div>
    </Modal>
  );
}
