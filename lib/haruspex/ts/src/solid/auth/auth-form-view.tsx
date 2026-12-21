import { Show, type Component, type JSX } from "solid-js";
import type { AuthFormState } from "./auth-form.js";
import type { UiTranslator } from "../../i18n/index.js";
import { useT } from "../ui/i18n/context.jsx";

export interface AuthFieldProps {
  label: string;
  value: string;
  onInput: JSX.EventHandler<HTMLInputElement, InputEvent>;
  disabled?: boolean;
  required?: boolean;
  placeholder: string;
  hint?: string;
}

export interface AuthButtonProps {
  type: "submit" | "button";
  variant: "primary" | "secondary";
  disabled?: boolean;
  class?: string;
  onClick?: () => void | Promise<void>;
  children?: JSX.Element;
}

export interface AuthFormViewProps {
  form: AuthFormState;
  translate?: UiTranslator;
  loading?: boolean;
  error?: string;
  showModeToggle?: boolean;
  hidePasskeyInfo?: boolean;
  hidePasskeyButton?: boolean;
  passkeyAvailable?: boolean;
  hasPasskeyAction?: boolean;
  requireInvite?: boolean;
  registrationRecovery?: boolean;
  onRetryRegistration?: () => void | Promise<void>;
  class?: string;
  components?: {
    Field?: Component<AuthFieldProps>;
    Button?: Component<AuthButtonProps>;
    Error?: Component<{ children?: JSX.Element }>;
  };
}

function Field(props: AuthFieldProps) {
  return (
    <label>
      <span>{props.label}</span>
      <input
        type="text"
        value={props.value}
        onInput={props.onInput}
        disabled={props.disabled}
        required={props.required}
        placeholder={props.placeholder}
      />
      <Show when={props.hint}>
        <small>{props.hint}</small>
      </Show>
    </label>
  );
}

function Button(props: AuthButtonProps) {
  return (
    <button type={props.type} disabled={props.disabled} class={props.class} onClick={props.onClick}>
      {props.children}
    </button>
  );
}

function ErrorMessage(props: { children?: JSX.Element }) {
  return <p role="alert">{props.children}</p>;
}

// keep the shared layout usable without the optional battery stylesheet.
const formStack = { display: "grid", gap: "var(--hx-space-4, 1rem)" };
const supportText = {
  margin: "0",
  color: "var(--hx-text-muted, currentColor)",
  "font-size": "var(--hx-type-small, 0.875rem)",
};

/** shared presentation; form state and transport policy are injected. */
export function AuthFormView(props: AuthFormViewProps) {
  const Input = props.components?.Field ?? Field;
  const Action = props.components?.Button ?? Button;
  const Error = props.components?.Error ?? ErrorMessage;
  const t = props.translate ?? useT();
  const recovering = () => props.registrationRecovery && props.form.mode() === "register";
  const fieldsDisabled = () => !!props.loading || !!recovering();

  return (
    <div
      class={props.class ? `hx-auth-view ${props.class}` : "hx-auth-view"}
      style={{ display: "grid", gap: "var(--hx-space-6, 1.5rem)" }}
    >
      <Show when={props.error}>
        <Error>{props.error}</Error>
      </Show>
      <form onSubmit={props.form.handleSubmit} class="hx-auth-view__form" style={formStack}>
        <Input
          label={t("auth-username")}
          value={props.form.username()}
          onInput={(e) => props.form.setUsername(e.currentTarget.value)}
          disabled={fieldsDisabled()}
          placeholder={t("auth-username-placeholder")}
          required
        />
        <Show when={props.form.mode() === "register"}>
          <Input
            label={t("auth-invite")}
            value={props.form.inviteCode()}
            onInput={(e) => props.form.setInviteCode(e.currentTarget.value)}
            disabled={fieldsDisabled()}
            placeholder={t("auth-invite-placeholder")}
            required={props.requireInvite !== false}
            hint={
              props.requireInvite === false ? t("auth-invite-optional") : t("auth-invite-required")
            }
          />
        </Show>
        <Action
          type="submit"
          variant="primary"
          disabled={props.form.isSubmitDisabled() || !!recovering()}
          class="hx-auth-view__action"
        >
          <Show
            when={props.loading}
            fallback={props.form.mode() === "login" ? t("auth-sign-in") : t("auth-create-account")}
          >
            {props.form.mode() === "login" ? t("auth-signing-in") : t("auth-creating-account")}
          </Show>
        </Action>
        <Show when={!props.hidePasskeyButton && props.hasPasskeyAction}>
          <Action
            type="button"
            variant="secondary"
            class="hx-auth-view__action"
            disabled={props.form.isSubmitDisabled() || !!recovering()}
            onClick={props.form.handlePasskeyClick}
          >
            <Show when={props.loading} fallback={t("auth-passkey")}>
              {t("auth-signing-in")}
            </Show>
          </Action>
        </Show>
      </form>
      <Show when={recovering()}>
        <div class="hx-auth-view__recovery" style={formStack} role="group" aria-label={t("auth-recovery-label")}>
          <p>{t("auth-recovery-description")}</p>
          <Show when={props.onRetryRegistration}>
            <Action
              type="button"
              variant="primary"
              disabled={props.loading}
              onClick={props.onRetryRegistration}
            >
              {t("auth-retry")}
            </Action>
          </Show>
          <Action
            type="button"
            variant="secondary"
            disabled={props.loading}
            onClick={() => props.form.selectMode("login")}
          >
            {t("auth-sign-in-instead")}
          </Action>
        </div>
      </Show>
      <Show when={props.showModeToggle ?? true}>
        <div
          class="hx-auth-view__mode"
          style={{
            "text-align": "center",
            "border-top": "1px solid var(--hx-border, ButtonBorder)",
            "padding-top": "var(--hx-space-4, 1rem)",
          }}
        >
          <p style={supportText}>
            {props.form.mode() === "login" ? t("auth-no-account") : t("auth-existing-account")}{" "}
            <button
              type="button"
              onClick={props.form.switchMode}
              disabled={props.loading}
              class="hx-auth-view__toggle"
              style={{
                padding: "0",
                border: "0",
                background: "none",
                color: "var(--hx-accent, LinkText)",
                "font-family": "inherit",
                "font-size": "inherit",
                "line-height": "inherit",
                opacity: props.loading ? 0.5 : undefined,
                cursor: props.loading ? "not-allowed" : "pointer",
              }}
            >
              {props.form.mode() === "login" ? t("auth-create-one") : t("auth-sign-in")}
            </button>
          </p>
        </div>
      </Show>
      <Show when={props.passkeyAvailable && !props.hidePasskeyInfo}>
        <div
          class="hx-auth-view__passkey-info"
          style={{
            background: "var(--hx-surface-raised, color-mix(in srgb, currentColor 5%, transparent))",
            "border-radius": "var(--hx-radius-sm, 0.375rem)",
            padding: "var(--hx-space-4, 1rem)",
          }}
        >
          <p style={{ ...supportText, "line-height": 1.625 }}>
            <Show
              when={props.form.mode() === "login"}
              fallback={t("auth-passkey-registration-info")}
            >
              {t("auth-passkey-login-info")}
            </Show>
          </p>
        </div>
      </Show>
    </div>
  );
}
