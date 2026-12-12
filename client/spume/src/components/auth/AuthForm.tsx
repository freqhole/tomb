import { createAuthForm, type AuthMode } from "@freqhole/haruspex/solid";
import { Show } from "solid-js";
import { Button } from "../buttons/Button";
import { Alert } from "../feedback/Alert";
import { TextInput } from "../forms/TextInput";
import { isWebAuthnAvailable } from "../../app/services/remotes/authService";

export type { AuthMode } from "@freqhole/haruspex/solid";

export interface AuthFormProps {
  /** initial mode: login or register */
  initialMode?: AuthMode;
  /** pre-fill the username field with a known/suggested username (e.g. the
   * user's own locally-known username) - purely a convenience default,
   * still fully editable. */
  initialUsername?: string;
  /** callback when form is submitted */
  onSubmit?: (data: {
    username: string;
    inviteCode?: string;
    mode: "login" | "register";
  }) => void | Promise<void>;
  /** callback when passkey button is clicked */
  onPasskeyClick?: (data: {
    username: string;
    inviteCode?: string;
    mode: "login" | "register";
  }) => void | Promise<void>;
  /** whether the form is in a loading state */
  loading?: boolean;
  /** error message to display */
  error?: string;
  /** callback when mode is switched */
  onModeChange?: (mode: AuthMode) => void;
  /** whether to show the mode toggle */
  showModeToggle?: boolean;
  /** hide the passkey info text (for P2P or tauri) */
  hidePasskeyInfo?: boolean;
  /** hide the passkey button */
  hidePasskeyButton?: boolean;
  /** additional classes for the container */
  class?: string;
}

// auth form component with login/register modes
export function AuthForm(props: AuthFormProps) {
  const form = createAuthForm({
    initialMode: props.initialMode,
    initialUsername: props.initialUsername,
    loading: () => !!props.loading,
    onSubmit: (data) => props.onSubmit?.(data),
    onPasskeyClick: (data) => props.onPasskeyClick?.(data),
    onModeChange: (mode) => props.onModeChange?.(mode),
  });

  const showModeToggle = () => props.showModeToggle ?? true;

  return (
    <div class={`space-y-6 ${props.class || ""}`}>
      {/* error message */}
      <Show when={props.error}>
        <Alert variant="error">{props.error}</Alert>
      </Show>

      {/* auth form */}
      <form onSubmit={form.handleSubmit} class="space-y-4">
        {/* username input */}
        <TextInput
          label="username"
          type="text"
          value={form.username()}
          onInput={(e) => form.setUsername(e.currentTarget.value)}
          disabled={props.loading}
          placeholder="enter your username"
          required
          variant="filled"
        />

        {/* invite code input (register only) */}
        <Show when={form.mode() === "register"}>
          <TextInput
            label="invite code"
            type="text"
            value={form.inviteCode()}
            onInput={(e) => form.setInviteCode(e.currentTarget.value)}
            disabled={props.loading}
            placeholder="enter your invite code"
            required
            variant="filled"
            hint="invite codes are required to create new accounts"
          />
        </Show>

        {/* submit button */}
        <Button type="submit" variant="primary" disabled={form.isSubmitDisabled()} class="w-full">
          <Show
            when={props.loading}
            fallback={form.mode() === "login" ? "sign in" : "create account"}
          >
            {form.mode() === "login" ? "signing in..." : "creating account..."}
          </Show>
        </Button>

        {/* passkey button (for P2P and HTTP login) */}
        <Show when={!props.hidePasskeyButton && props.onPasskeyClick}>
          <Button
            type="button"
            variant="secondary"
            disabled={form.isSubmitDisabled()}
            class="w-full"
            onClick={form.handlePasskeyClick}
          >
            <Show when={props.loading} fallback="sign in with passkey">
              signing in...
            </Show>
          </Button>
        </Show>
      </form>

      {/* mode switch */}
      <Show when={showModeToggle()}>
        <div class="text-center border-t border-[var(--color-border-default)] pt-4">
          <p class="body-sm text-[var(--color-text-tertiary)]">
            {form.mode() === "login" ? "don't have an account?" : "already have an account?"}{" "}
            <button
              type="button"
              onClick={form.switchMode}
              disabled={props.loading}
              class="text-[var(--color-accent-500)] hover:text-[var(--color-accent-400)] disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              {form.mode() === "login" ? "create one" : "sign in"}
            </button>
          </p>
        </div>
      </Show>

      {/* info text - hide for P2P/tauri where webauthn isn't used */}
      <Show when={isWebAuthnAvailable() && !props.hidePasskeyInfo}>
        <div class="bg-[var(--color-bg-secondary)] rounded p-4">
          <p class="caption text-[var(--color-text-tertiary)] leading-relaxed">
            <Show
              when={form.mode() === "login"}
              fallback={
                <>
                  freqhole uses passwordless authentication. you'll use your device's built-in
                  security (fingerprint, face recognition, or security key) to create and access
                  your account.
                </>
              }
            >
              use your device's built-in security (fingerprint, face recognition, or security key)
              to sign in securely.
            </Show>
          </p>
        </div>
      </Show>
    </div>
  );
}
