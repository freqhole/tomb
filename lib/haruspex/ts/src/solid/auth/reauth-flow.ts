// headless re-authentication flow: loading/error state around a single
// injected `authenticate` call, plus a close guard that refuses to close
// while a request is in flight. pairs naturally with `createAuthForm` -
// pass this flow's `isLoading`/`submit` straight through as that
// primitive's `loading`/`onSubmit` deps.

import { createSignal, type Accessor } from "solid-js";
import type { AuthFormData } from "./auth-form.js";
import type { RegistrationRecovery } from "../../webauthn/transport.js";

export type AuthenticationAttempt = { success: boolean; error?: string } & RegistrationRecovery;

export interface ReauthFlowDeps {
  /** performs the actual re-authentication against whatever transport the
   *  caller is using. resolve with `{ success: false }` (or reject) on
   *  failure - both are treated as failures and surface `error`. */
  authenticate(data: AuthFormData): Promise<AuthenticationAttempt>;
  /** called once `authenticate` resolves with `success: true`. */
  onSuccess(): void;
  /** called from `close()`, but only when not currently loading. */
  onClose(): void;
  /** receives the original failure for consumer logging or notification. */
  onError?(error: unknown): void;
}

export interface ReauthFlowState {
  isLoading: Accessor<boolean>;
  error: Accessor<string | null>;
  registrationRecovery: Accessor<boolean>;
  canRetryRegistration: Accessor<boolean>;
  retryRegistration(): Promise<void>;
  clearRecovery(): void;
  /** runs `authenticate`, calling `onSuccess` on success or setting
   *  `error` on failure. */
  submit(data: AuthFormData): Promise<void>;
  /** clears any error and calls `onClose`, unless a submit is in flight. */
  close(): void;
}

export function createReauthFlow(deps: ReauthFlowDeps): ReauthFlowState {
  const [isLoading, setIsLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [registrationRecovery, setRegistrationRecovery] = createSignal(false);
  let retry: RegistrationRecovery["retryRegistration"];
  const [canRetryRegistration, setCanRetryRegistration] = createSignal(false);

  async function submit(data: AuthFormData): Promise<void> {
    if (isLoading()) return;
    if (data.mode === "register" && registrationRecovery()) return;
    clearRecovery();
    await run(() => deps.authenticate(data));
  }

  async function retryRegistration(): Promise<void> {
    if (isLoading() || !retry) return;
    await run(retry);
  }

  function clearRecovery(): void {
    if (isLoading()) return;
    retry = undefined;
    setCanRetryRegistration(false);
    setRegistrationRecovery(false);
    setError(null);
  }

  async function run(attempt: () => Promise<AuthenticationAttempt>): Promise<void> {
    setError(null);
    setIsLoading(true);
    try {
      const result = await attempt();
      retry = result.retryRegistration;
      setCanRetryRegistration(!!retry);
      setRegistrationRecovery(!!result.registrationRecovery);
      if (!result.success) {
        throw new Error(result.error ?? "authentication failed");
      }
      deps.onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : "authentication failed");
      deps.onError?.(err);
    } finally {
      setIsLoading(false);
    }
  }

  function close(): void {
    if (isLoading()) return;
    clearRecovery();
    deps.onClose();
  }

  return {
    isLoading, error, submit, close, registrationRecovery, canRetryRegistration,
    retryRegistration, clearRecovery,
  };
}
