import { onMount, Show, type Component } from "solid-js";
import type { HubClient } from "../../hub/client.js";
import { isWebAuthnAvailable, loginWithPasskey, registerWithPasskey } from "../../webauthn/index.js";
import { createHubAccount } from "./hub-account.js";
import { createAuthForm } from "../auth/auth-form.js";
import { AuthFormView, type AuthFormViewProps } from "../auth/auth-form-view.jsx";
import { createReauthFlow } from "../auth/reauth-flow.js";
import { GroupPanel } from "../admin/group-panel.jsx";
import type { GroupPanelProps } from "../admin/group-panel.jsx";
import { defaultUiTranslator, type UiTranslator } from "../../i18n/index.js";

export interface HubAccountPanelProps {
  client: HubClient;
  onError(error: unknown): void;
  requireInvite?: boolean;
  authComponents?: AuthFormViewProps["components"];
  translate?: UiTranslator;
  GroupView?: Component<GroupPanelProps>;
  class?: string;
}

export function HubAccountPanel(props: HubAccountPanelProps) {
  const state = createHubAccount(props.client, props.onError);
  const Groups = props.GroupView ?? GroupPanel;
  const t = props.translate ?? defaultUiTranslator;
  const flow = createReauthFlow({
    authenticate: (data) =>
      data.mode === "register"
        ? registerWithPasskey(props.client.transport, data)
        : loginWithPasskey(props.client.transport, { username: data.username }),
    onSuccess: () => {
      void state.refresh(true);
    },
    onClose: () => {},
    onError: props.onError,
  });
  const form = createAuthForm({
    requireInvite: props.requireInvite,
    loading: () => flow.isLoading() || state.loading(),
    onSubmit: flow.submit,
    onModeChange: flow.clearRecovery,
  });
  onMount(() => {
    void state.refresh();
  });
  return (
    <section aria-label={t("account-region")} class={props.class}>
      <button
        disabled={state.loading()}
        onClick={() => {
          void state.refresh();
        }}
      >
        {t("account-refresh")}
      </button>
      <Show when={state.error()}>
        <p role="alert">{state.error()}</p>
      </Show>
      <Show
        when={state.account()}
        fallback={
          <AuthFormView
            form={form}
            translate={t}
            loading={flow.isLoading() || state.loading()}
            error={flow.error() ?? undefined}
            requireInvite={props.requireInvite}
            components={props.authComponents}
            passkeyAvailable={isWebAuthnAvailable()}
            registrationRecovery={flow.registrationRecovery()}
            onRetryRegistration={flow.canRetryRegistration() ? flow.retryRegistration : undefined}
          />
        }
      >
        {(account) => (
          <>
            <h2>{account().username}</h2>
            <p>
              {t("account-id")}: <code>{account().userId}</code>
            </p>
            <button
              disabled={state.loading()}
              onClick={async () => {
                await state.logout();
                if (!state.account()) form.selectMode("login");
              }}
            >
              {t("account-sign-out")}
            </button>
            <Groups state={state} translate={t} showError={false} />
          </>
        )}
      </Show>
    </section>
  );
}
