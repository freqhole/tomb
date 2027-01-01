export { HxGroupPanel, type HxGroupPanelProps } from "./access/group-panel.jsx";
export { UiI18nProvider, useT } from "./i18n/context.jsx";
export * from "./primitives/index.js";
export * from "./patterns/index.js";
export {
  SocialPanel,
  SocialPanelTrigger,
  SocialPanelFlyout,
  type SocialPanelProps,
  type SocialPanelTriggerProps,
  type SocialPanelFlyoutProps,
  type SocialPanelFlyoutRenderProps,
} from "./social-panel/social-panel.jsx";
export { Workspace, type WorkspaceProps } from "./social-panel/workspace.jsx";
export type { SocialPanelConfig } from "./social-panel/tabs.jsx";
export { navigate, type SocialPanelRoute, type SocialPanelTarget } from "./social-panel/route.js";
export type { InlineChatData } from "./chat/inline/chat-inline.jsx";
export { HxKnockRequestFields, type HxKnockRequestFieldsProps } from "./access/knock-request-fields.jsx";
export { AccessRequest } from "./access/access-request.jsx";
export { AppConsent, type AppConsentChoice, ConnectedApps } from "./consent/app-consent.jsx";
export { AppDetail, type AppDetailActions, type AppDetailProps } from "./apps/app-detail.jsx";
export type { AppAccess, AppAddedView, AppDetailsPatch, AppDirectory, AppInviteDraft, AppInviteStatus, AppInviteView, AppKnockDecision, AppKnockView, AppMemberView, AppRelayView, AppRole, AppView } from "./apps/app-directory.js";
export { AppKnockCard } from "./apps/app-knock-card.jsx";
export { AppRow, AppRows, type AppRowView } from "./apps/app-row.jsx";
export { BackupRecovery } from "./devices/backup-recovery.jsx";
export { DeviceApproval, DeviceLink } from "./devices/device-link.jsx";
export {
  SecurityDevicesSection,
  ProtectAccountChecklist,
  type AccountProtectionView,
  type ProtectAccountChecklistProps,
  type SecurityDeviceItem,
  type SecurityDeviceIcon,
  type SecurityDeviceKind,
  type SecurityDevicesSectionProps,
} from "./devices/security-devices.jsx";
export {
  AddSecurityKeyFlow,
  DeviceNameStep,
  DeviceRemovalFlow,
  FriendDeviceNotice,
  KeyRotationPicker,
  LostDeviceFlow,
  RotationStatusCard,
  type AddSecurityKeyProps,
  type DeviceNameStepProps,
  type DeviceRemovalFlowProps,
  type FriendDeviceNoticeProps,
  type KeyRotationPickerProps,
  type LostDeviceFlowProps,
  type RotationInterval,
} from "./devices/security-flows.jsx";
export { DeviceSyncNotice, DeviceSyncStatus } from "./devices/device-sync.jsx";
export { IdentityMove } from "./devices/identity-move.jsx";
export { IdentityFrozen } from "./devices/identity-frozen.jsx";
export { RulesTooNewNotice } from "./devices/rules-too-new-notice.jsx";
export { GroupDirectory } from "./directory/group-directory.jsx";
export { AccessApproval } from "./groups/access-approval.jsx";
export { GrantedAccess } from "./access/granted-access.jsx";
export { LifetimeChoice } from "./policy/lifetime-choice.jsx";
export { CreateGroup, type CreateGroupDraft } from "./groups/create-group.jsx";
export { CreateGroupSheet, type CreateGroupSheetProps } from "./groups/create-group-sheet.jsx";
export { GroupDetail, GroupList, type GroupListItem } from "./groups/group-access.jsx";
export { MembershipCredential } from "./groups/membership-credential.jsx";
export { ConnectedInstances } from "./instances/connected-instances.jsx";
export { InstanceTrust } from "./instances/instance-trust.jsx";
export { NetworkMap } from "./network/network-map.jsx";
export { NetworkPlayer } from "./network/network-player.jsx";
export { TraceTimeline } from "./network/trace-timeline.jsx";
export type { NetworkTraceEntry, NetworkTraceView } from "./network/trace-view.js";
export { AudiencePolicy } from "./policy/audience-policy.jsx";
export { VersionNotice } from "./policy/version-notice.jsx";
export {
  ChatComposer,
  type ChatComposerAttachment,
  type ChatComposerProps,
  type ChatComposerState,
} from "./chat/composer/composer.jsx";
export { ChatConversationHeader, type ChatConversationHeaderProps } from "./chat/conversation-header.jsx";
export { ChatConversationList, type ChatConversationListProps } from "./chat/tab/conversation-list.jsx";
export { ChatConversationView, type ChatConversationViewProps } from "./chat/tab/conversation-view.jsx";
export {
  ChatMessageList,
  type ChatMessage,
  type ChatMessageDay,
  type ChatMessageListProps,
  type ChatMessagePointerEvent,
  type ChatMessageStatus,
} from "./chat/thread/message-list.jsx";
export { DEFAULT_CHAT_GROUP_WINDOW_MS, groupMessages, type GroupedChatMessage } from "./chat/thread/group-messages.js";
export {
  ChatReactionPicker,
  DEFAULT_CUSTOM_REACTION_MAX_LENGTH,
  type ChatReactionPickerProps,
} from "./chat/reactions/reaction-picker.jsx";
export {
  ChatReactionOverlay,
  placeReactionOverlay,
  type ChatReactionOverlayPlacement,
  type ChatReactionOverlayProps,
  type ChatReactionOverlayRect,
} from "./chat/reactions/reaction-overlay.jsx";
export {
  createMessageReaction,
  type MessageReactionController,
  type MessageReactionTarget,
} from "./chat/reactions/message-reaction.js";
export type { ChatReactionLayerOptions } from "./chat/reactions/reaction-layer.jsx";
export { ChatReactionRow, type ChatReactionRowProps } from "./chat/reactions/reaction-row.jsx";
export { ChatThread, type ChatThreadProps } from "./chat/thread/thread.jsx";
export { findUnreadDividerId, placeDelivery, placeReadReceipts } from "./chat/thread/thread-logic.js";
export { createChatCompose, type ChatComposeOptions, type ChatComposerContext } from "./chat/composer/compose-state.js";
export type {
  ChatConversation,
  ChatDeleteScope,
  ChatHeldBy,
  ChatMessageActions,
  ChatReaction,
  ChatReactionOption,
  ChatReader,
  ChatReplyQuote,
} from "./chat/types.js";
export { memorySource, type ListDirection, type ListSource, type ListStatus, type MemorySourceOptions } from "./list/source.js";
export { VirtualList, type VirtualListProps } from "./list/virtual-list.jsx";
export { ThreadList, type ThreadListControls, type ThreadListProps, type ThreadStart } from "./list/thread-list.jsx";
export { FilterChips, type FilterChipOption, type FilterChipsProps } from "./list-tools/filter-chips.jsx";
export { ListSearch, type ListSearchProps } from "./list-tools/list-search.jsx";
export {
  FRIEND_CONTEXT_MENU_ACTIONS,
  FriendContextMenu,
  type FriendContextMenuAction,
  type FriendContextMenuProps,
} from "./chat/friend-context-menu.jsx";
export { HxPendingConnections, type HxPendingConnectionsProps } from "./connections/pending-connections.jsx";
export { HxPeerServerSummary, type HxPeerServerSummaryProps } from "./connections/peer-server-summary.jsx";
export { FirstRun, RestoredLines, type FirstRunAction, type FirstRunClasses, type FirstRunModel, type FirstRunProps } from "./first-run/first-run.jsx";
export { FirstRunFlow, type FirstRunFlowProps } from "./first-run/first-run-flow.jsx";
export { firstRunModelFromBootstrap } from "./first-run/bootstrap-model.js";
export { FirstRunPresence, type FirstRunPresenceClasses, type FirstRunPresenceProps } from "./first-run/first-run-presence.jsx";
export { AddFriendSheet, type AddFriendSheetClasses, type AddFriendSheetProps } from "./friends/add-friend-sheet.jsx";
export { FriendList, FriendsMixed, type FriendListProps, type FriendsMixedProps } from "./friends/friends-mixed.jsx";
export {
  FriendDetail,
  type FriendDetailClasses,
  type FriendDetailProps,
  type FriendDetailRemoveStep,
} from "./friends/friend-detail.jsx";
export { FriendRow, type FriendRowClasses, type FriendRowDetails, type FriendRowProps } from "./friends/friend-row.jsx";
export {
  PanelPopover,
  type PanelPopoverClasses,
  type PanelPopoverProps,
  type PanelPopoverTabOption,
  type PanelTab,
} from "./panel-shell/panel-popover.jsx";
export {
  PanelToolbar,
  type PanelConnection,
  type PanelToolbarClasses,
  type PanelToolbarProps,
} from "./panel-shell/panel-toolbar.jsx";
export {
  AccentSwatchRow,
  type AccentSwatchOption,
  type AccentSwatchRowClasses,
  type AccentSwatchRowProps,
  type AccentSwatchTone,
} from "./profile/accent-swatch-row.jsx";
export { AccentPicker } from "./profile/accent-picker.jsx";
export { HxInboxPanel, type HxInboxPanelProps } from "./inbox/inbox-panel.jsx";
export { InboxAppCard, type InboxAppCardAction, type InboxAppCardProps } from "./inbox/app-card.jsx";
export { InboxList, type InboxFilter, type InboxListProps, type InboxRowView } from "./inbox/inbox-list.jsx";
export { ShareList, type ShareItem, type ShareListProps } from "./inbox/share-list.jsx";
export { PersonRow, type PersonRowClasses, type PersonRowProps } from "./people/person-row.jsx";
export {
  MemberAvatarStack,
  type MemberAvatarItem,
  type MemberAvatarStackProps,
  type MemberAvatarStackSize,
  type MemberAvatarTone,
} from "./people/member-avatar-stack.jsx";
export { PresenceDot, type PresenceDotClasses, type PresenceDotProps } from "./people/presence-dot.jsx";
export { HxPresentationCard, AvatarWithStatus, type AvatarPresence, type AvatarWithStatusProps, type PresentationCard } from "./presentation/index.js";
export { StatusBadge, type StatusBadgeClasses, type StatusBadgeProps } from "./people/status-badge.jsx";
export {
  ProfileEditor,
  type ProfileAccentOption,
  type ProfileDraft,
  type ProfileEditorClasses,
  type ProfileEditorProps,
} from "./profile/profile-editor.jsx";
export { ProfileView, type ProfileViewClasses, type ProfileViewDetails, type ProfileViewProps } from "./profile/profile-view.jsx";
export {
  AVATAR_ACCEPT,
  AVATAR_MAX_PX,
  AvatarPicker,
  canvasResize,
  checkAvatarFile,
  type AvatarFileCheck,
  type AvatarPickerClasses,
  type AvatarPickerProps,
  type AvatarPickerState,
} from "./profile/avatar-picker.jsx";
export { RequestCard, type RequestCardClasses, type RequestCardProps } from "./requests/request-card.jsx";
export { JoinInvite, type JoinInviteSource } from "./requests/join-invite.jsx";
export { createJoinInviteSource, type JoinInviteSourceOptions } from "./requests/join-invite-source.js";
export { RequestList, type RequestListClasses, type RequestListEntry, type RequestListExtra, type RequestListProps } from "./requests/request-list.jsx";
export { EmptyState, type EmptyStateClasses, type EmptyStateProps } from "./shared/empty-state.jsx";
export { SegmentedChoice, type SegmentedChoiceClasses, type SegmentedChoiceOption, type SegmentedChoiceProps } from "./settings/segmented-choice.jsx";
export { ToggleRow, type ToggleRowClasses, type ToggleRowProps } from "./settings/toggle-row.jsx";
export { NotificationSettings } from "./settings/notifications/notification-settings.jsx";
export { createNotificationControls, DEFAULT_NOTIFICATION_PREFERENCES, silentSoundPort, type NotificationControls, type NotificationPreferences, type NotificationSound, type SoundNotification, type SoundPort } from "../../sounds/sounds.js";
export { createWebAudioSoundPort } from "../../sounds/web-audio.js";
export { notificationPreferenceStorage } from "../../sounds/preferences.js";
export { useNotificationContext } from "./social-panel/notification-context.js";
export { ReachabilityChoice, type ReachabilityChoiceProps } from "./settings/reachability-choice.jsx";
export { PresenceAudienceChoice, type PresenceAudienceChoiceProps } from "./settings/presence-audience-choice.jsx";
export { StorageUsageBar, type StorageUsage, type StorageUsageBarProps } from "./relays/storage-usage.jsx";
export type { ReachabilityView } from "../../panel/view-models/settings.js";
export { ConnectionRow, type ConnectionRowClasses, type ConnectionRowProps, type ConnectionStatus } from "./settings/connection-row.jsx";
export { BackupRow, type BackupRowClasses, type BackupRowProps, type BackupStatus } from "./settings/backup-row.jsx";
export { BackupSettings } from "./settings/backup-settings.jsx";
export { StorageSettings, type StorageReport } from "./settings/storage/storage-settings.jsx";
export {
  DangerZone,
  DestroyConfirmSheet,
  type DangerZoneClasses,
  type DangerZoneProps,
  type DestroyConfirmSheetClasses,
  type DestroyConfirmSheetProps,
} from "./settings/danger-zone.jsx";
export {
  SettingsScreen,
  type IncomingRequestsPolicy,
  type ProfileVisibility,
  type SettingsScreenClasses,
  type SettingsScreenProps,
  type SettingsToggleView,
} from "./settings/settings-screen.jsx";
export {
  SettingsHub,
  type SettingsHubLinkRow,
  type SettingsHubProps,
  type SettingsHubScreen,
  type SettingsReachability,
  type SettingsRequests,
} from "./settings/hub/settings-hub.jsx";
export type { AddFriendState, AddFriendViewModel, PersonView } from "../../panel/view-models/add-friend.js";
export type { FriendAction, FriendListViewModel, FriendPresence, FriendView } from "../../panel/view-models/friend-list.js";
export type { ConnectedAppView, ConsentRequestView } from "../../panel/view-models/consent.js";
export type {
  BackupRecoveryView, DeviceApprovalView, DeviceLinkView, DeviceListView, DeviceSyncView, IdentityFrozenView, IdentityMoveView, SyncNoticeView,
} from "../../panel/view-models/devices.js";
export type { GroupDirectoryView } from "../../panel/view-models/group-directory.js";
export type { AccessApprovalView, GroupDetailView, GroupView, MembershipCredentialView } from "../../panel/view-models/groups.js";
export type { GrantLifetime } from "../../panel/view-models/grant-lifetime.js";
export type { ConnectedInstancesView, InstanceTrustReference, InstanceTrustView, TrustedGroupGrant } from "../../panel/view-models/instances.js";
export type { VersionNoticeViewModel } from "../../panel/view-models/version-notice.js";
export type {
  FriendRequestAction,
  FriendRequestListViewModel,
  FriendRequestView,
  IncomingFriendRequestView,
  OutgoingFriendRequestView,
} from "../../panel/view-models/friend-requests.js";
