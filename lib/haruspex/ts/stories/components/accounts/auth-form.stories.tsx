import { defaultUiTranslator } from "@freqhole/haruspex/i18n";
import { HxAuthForm, type HxAuthFormProps } from "@freqhole/haruspex/solid/ui/accounts";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { action } from "storybook/actions";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";

type AuthForm = HxAuthFormProps["form"];

function fieldSetter(name: string, current: string): AuthForm["setUsername"] {
  const log = action(name);
  return fn((value: string | ((previous: string) => string)) => {
    const next = typeof value === "function" ? value(current) : value;
    log(next);
    return next;
  }) as AuthForm["setUsername"];
}

function formHandler(name: string) {
  const log = action(name);
  return fn<AuthForm["handleSubmit"]>(async event => {
    event?.preventDefault();
    log(event);
  });
}

function authForm(mode: "login" | "register", username: string, inviteCode: string, submitDisabled: boolean): AuthForm {
  return {
    mode: () => mode,
    username: () => username,
    setUsername: fieldSetter("form.setUsername", username),
    inviteCode: () => inviteCode,
    setInviteCode: fieldSetter("form.setInviteCode", inviteCode),
    isSubmitDisabled: () => submitDisabled,
    switchMode: fn(action("form.switchMode")),
    selectMode: fn(action("form.selectMode")),
    handleSubmit: formHandler("form.handleSubmit"),
    handlePasskeyClick: formHandler("form.handlePasskeyClick"),
  };
}

const meta = {
  title: "Components/Accounts/Auth form",
  component: HxAuthForm,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F12", needs: [] } },
  args: {
    form: authForm("login", "", "", true),
    translate: defaultUiTranslator,
    onRetryRegistration: fn(),
  },
  render: args => {
    const [, updateArgs] = useArgs();
    return (
      <main>
        <HxAuthForm
          {...args}
          form={{
            ...args.form,
            setUsername: ((username: string) => {
              args.form.setUsername(username);
              updateArgs({ form: { ...args.form, username: () => username } });
              return username;
            }) as AuthForm["setUsername"],
            setInviteCode: ((inviteCode: string) => {
              args.form.setInviteCode(inviteCode);
              updateArgs({ form: { ...args.form, inviteCode: () => inviteCode } });
              return inviteCode;
            }) as AuthForm["setInviteCode"],
          }}
        />
      </main>
    );
  },
} satisfies Meta<typeof HxAuthForm>;

export default meta;
type Story = StoryObj<typeof meta>;

export const SignIn: Story = {
  name: "sign in",
  parameters: { docs: { description: { story: "an empty sign-in form; submit stays disabled until a username is entered." } }, haruspex: { flow: "F12", needs: [] } },
};
export const SignInReady: Story = {
  name: "sign in ready",
  args: { form: authForm("login", "nancy", "", false) },
  parameters: { docs: { description: { story: "a username is entered and the form can be submitted." } }, haruspex: { flow: "F12", needs: [] } },
};
export const SigningIn: Story = {
  name: "signing in",
  args: { form: authForm("login", "nancy", "", true), loading: true },
  parameters: { docs: { description: { story: "the passkey ceremony is running; fields and buttons are disabled." } }, haruspex: { flow: "F12", needs: [] } },
};
export const WithPasskey: Story = {
  name: "with passkey",
  args: { form: authForm("login", "nancy", "", false), passkeyAvailable: true, hasPasskeyAction: true },
  parameters: { docs: { description: { story: "the browser supports passkeys, so a passkey button and a short explanation are shown." } }, haruspex: { flow: "F12", needs: [] } },
};
export const SignInError: Story = {
  name: "sign in error",
  args: { form: authForm("login", "nancy", "", false), error: defaultUiTranslator("error-passkey-authentication-failed") },
  parameters: { docs: { description: { story: "the last attempt failed and the error is shown above the form." } }, haruspex: { flow: "F12", needs: [] } },
};
export const CreateAccount: Story = {
  name: "create account",
  args: { form: authForm("register", "", "", true) },
  parameters: { docs: { description: { story: "account creation on an invite-only hub; the invite code is required." } }, haruspex: { flow: "F12", needs: [] } },
};
export const CreateAccountOpen: Story = {
  name: "create account with optional invite",
  args: { form: authForm("register", "nancy", "", false), requireInvite: false },
  parameters: { docs: { description: { story: "the hub allows open signup, so the invite code is optional." } }, haruspex: { flow: "F12", needs: [] } },
};
export const CreatingAccount: Story = {
  name: "creating account",
  args: { form: authForm("register", "nancy", "welcome-2026", true), loading: true },
  parameters: { docs: { description: { story: "the registration ceremony is running." } }, haruspex: { flow: "F12", needs: [] } },
};
export const Recovery: Story = {
  name: "registration recovery",
  args: { form: authForm("register", "nancy", "welcome-2026", false), registrationRecovery: true },
  parameters: { docs: { description: { story: "registration was not confirmed; retry the same completion or sign in instead." } }, haruspex: { flow: "F12", needs: [] } },
};
export const RecoveryWithoutRetry: Story = {
  name: "registration recovery without retry",
  args: { form: authForm("register", "nancy", "welcome-2026", false), registrationRecovery: true, onRetryRegistration: undefined },
  parameters: { docs: { description: { story: "the completion cannot be retried, so only signing in is offered." } }, haruspex: { flow: "F12", needs: [] } },
};
export const WithoutModeToggle: Story = {
  name: "without mode toggle",
  args: { showModeToggle: false },
  parameters: { docs: { description: { story: "a host that only allows signing in hides the create-account link." } }, haruspex: { flow: "F12", needs: [] } },
};
