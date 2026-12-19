// optional SolidJS state and presentation; transports stay in consuming apps.
export { createAddPeer } from "./add-peer.js";
export { createHubSelection, type HubSelection } from "./hub-selection.js";
export { createHubAccount, type HubAccountState } from "./hub-account.js";
export { createUserAdmin, type UserAdminClient } from "./user-admin.js";
export { createBusyActions, type BusyActions, type BusyActionsOptions } from "./busy-actions.js";

export {
  createAuthForm,
  type AuthMode,
  type AuthFormData,
  type AuthFormDeps,
  type AuthFormState,
} from "./auth-form.js";
export {
  createReauthFlow,
  type AuthenticationAttempt,
  type ReauthFlowDeps,
  type ReauthFlowState,
} from "./reauth-flow.js";
export { createAuthStatus, type AuthStatusStore } from "./auth-status.js";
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
} from "./user-autocomplete.js";
export {
  createKnockInbox,
  adminRemotesOf,
  type KnockAcceptDecision,
  type KnockRowError,
  type KnockInboxDeps,
  type KnockInboxState,
} from "./knock-inbox.js";
