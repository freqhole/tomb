// optional SolidJS state and presentation; transports stay in consuming apps.
export { createAddPeer } from "./add-peer.js";
export {
  PendingConnections,
  type PendingConnectionsProps,
  type PendingConnectionImageProps,
  type PendingConnectionsClasses,
} from "./pending-connections.jsx";
export { createHubSelection, type HubSelection } from "./hub-selection.js";
export { HubSelector, type HubSelectorProps } from "./hub-selector.jsx";
export { createHubAccount, type HubAccountState } from "./hub-account.js";
export { createUserAdmin, type UserAdminClient } from "./user-admin.js";
export { createBusyActions, type BusyActions, type BusyActionsOptions } from "./busy-actions.js";
export { KnockRequestFields, type KnockRequestFieldsProps } from "./knock-request-fields.jsx";
export { PeerServerSummary, type PeerServerSummaryProps } from "./peer-server-summary.jsx";
export { GroupPanel, type GroupPanelProps } from "./group-panel.jsx";
export { HubAccountPanel, type HubAccountPanelProps } from "./hub-account-view.jsx";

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
export {
  AuthFormView,
  type AuthFormViewProps,
  type AuthFieldProps,
  type AuthButtonProps,
} from "./auth-form-view.jsx";
export { createAuthStatus, type AuthStatusStore } from "./auth-status.js";
export {
  createProfile,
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
