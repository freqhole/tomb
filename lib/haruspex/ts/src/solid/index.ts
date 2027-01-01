// optional SolidJS state and presentation; transports stay in consuming apps.
export { createAddPeer } from "./peers/add-peer.js";
export { createLychgateSelection, type LychgateSelection } from "./lychgate/lychgate-selection.js";
export { createLychgateAccount, type LychgateAccountState } from "./lychgate/lychgate-account.js";
export { createUserAdmin, type UserAdminClient } from "./admin/user-admin.js";
export {
  appAccountPerson,
  createAppHostDirectory,
  type AppHost,
  type AppHostDirectory,
  type AppHostDirectoryOptions,
} from "./admin/app-directory.js";
export { createBusyActions, type BusyActions, type BusyActionsOptions } from "./busy-actions.js";

export {
  createAuthForm,
  type AuthMode,
  type AuthFormData,
  type AuthFormDeps,
  type AuthFormState,
} from "./auth/auth-form.js";
export {
  createReauthFlow,
  type AuthenticationAttempt,
  type ReauthFlowDeps,
  type ReauthFlowState,
} from "./auth/reauth-flow.js";
export { createAuthStatus, type AuthStatusStore } from "./auth/auth-status.js";
export {
  createProfile,
  createAddPasskey,
  type AddPasskeyMode,
  type AddPasskeyDeps,
  type InviteCodeSummary,
  type PasskeySummary,
  type ProfileClient,
  type ProfileData,
  type ProfileHooks,
  type ProfileResult,
  type WhoAmI,
} from "./profile.js";
export {
  createUserAutocomplete,
  type UserAutocompleteOptions,
  type UserAutocompleteUser,
  type UserSelection,
} from "./admin/user-autocomplete.js";
export {
  createKnockInbox,
  adminRemotesOf,
  type KnockAcceptDecision,
  type KnockRowError,
  type KnockInboxDeps,
  type KnockInboxState,
} from "./knock/knock-inbox.js";
