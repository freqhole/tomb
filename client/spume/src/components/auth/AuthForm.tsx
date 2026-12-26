import {
  createAuthForm, type AuthMode,
} from "@freqhole/haruspex/solid";
import { AuthFormView, type AuthFormViewProps } from "@freqhole/haruspex/solid/views";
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
  initialInviteCode?: string;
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
  registrationRecovery?: boolean;
  onRetryRegistration?: () => void | Promise<void>;
}

const components: NonNullable<AuthFormViewProps["components"]> = {
  Field: (props) => <TextInput {...props} type="text" variant="filled" />,
  Button,
  Error: (props) => <Alert variant="error">{props.children}</Alert>,
};

export function AuthForm(props: AuthFormProps) {
  const form = createAuthForm({
    initialMode: props.initialMode,
    initialUsername: props.initialUsername,
    initialInviteCode: props.initialInviteCode,
    loading: () => !!props.loading,
    onSubmit: (data) => props.onSubmit?.(data),
    onPasskeyClick: (data) => props.onPasskeyClick?.(data),
    onModeChange: (mode) => props.onModeChange?.(mode),
  });

  return (
    <AuthFormView {...props} form={form} components={components}
      passkeyAvailable={isWebAuthnAvailable()} hasPasskeyAction={!!props.onPasskeyClick} />
  );
}
