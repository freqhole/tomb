//! the peer core and its runtime ports, independent of transport adapters and hosts.
//! remove this module with its peer consumers; the protocol and stores do not need it.

pub mod avatar;
pub mod bootstrap;
mod bridge;
mod clock;
pub(crate) mod core;
mod ids;
#[cfg(feature = "iroh")]
mod iroh_key_map;
#[cfg(feature = "iroh")]
mod iroh_transport;
mod ports;
pub mod wire;

pub use crate::inbox::read_model::{
    InboxActionResult, InboxActionRole, InboxCommandError, InboxCounts, InboxEntry,
    InboxEntryAction, InboxEntryState, InboxFilter, InboxKind, InboxKindCounts, InboxListOptions,
    InboxMessage, InboxPage, InboxPerson, InboxResolution, InboxResult, InboxSelection,
    InboxTarget, Notification, NotificationContext, NotificationFilter, NotificationPolicy,
    NotificationPreview, NotificationSink, NotificationUrgency, PeerEvent, PeerEventListener,
    QuietHours,
};
pub use crate::lychgate_admin::resource as admin;
pub use crate::social::Reachability;
#[cfg(any(test, feature = "test-utils"))]
pub(crate) use bridge::handle as bridge_handle;
pub use bridge::{changed_event, BridgeError, PeerBridge};
pub use clock::SystemClock;
#[cfg(any(test, feature = "test-utils"))]
pub(crate) use core::proof::sign_for as sign_fixture_message_for;
#[cfg(any(test, feature = "test-utils"))]
pub(crate) use core::proof::sign_outbound as sign_fixture_message;
#[cfg(feature = "seal")]
pub use core::ManagedSeal;
#[cfg(feature = "test-utils")]
pub(crate) use core::{chat_id, pair_thread, write_chat_history, ThreadRecord};
#[cfg(feature = "backup")]
pub use core::{
    open_backup, preview_backup, recover_from_backup, BackupCopies, BackupCopy, BackupCopyChanged,
    BackupCopyFound, BackupCopyState, BackupDatasetUsage, BackupEnabled, BackupExportSummary,
    BackupFile, BackupHubUsage, BackupImported, BackupPreview, BackupReason, BackupRestored,
    BackupState, BackupStatus, BackupUsage, ChatImport, ExportAvatar, OpenedBackup, PeerBackup,
    PeerBackupError, PrfUnavailable, Recovered, RecoveryCodeState, RecoveryCodeStatus,
    RestoreRefusal, RestoreRefused,
};
pub use core::{
    AppData, AppDataListener, AppSend, APP_DATA_MAX_BYTES, APP_DATA_PER_SENDER_PER_MINUTE,
    APP_DATA_SUBSCRIBERS_PER_APP,
};
pub use core::{
    AppError, AppExtensions, AppRegistration, AvatarView, ChangeHook, ConsentAccess,
    ConsentRequest, ConsentScopes, DeviceApp, DeviceAppearance, DeviceChangeRefusal, DeviceIcon,
    DeviceLinkApproval, DeviceLinkError, DevicePlatform, EraseNotice, EraseOutcome, EraseRecipient,
    EraseReport, EraseRetract, FriendHostedApp, GroupCreateOptions, GroupError, GroupErrorCode,
    InviteInput, InviteResult, KnockAnswer, KnockAnswerOptions, KnockAudience, KnockError,
    KnockErrorCode, LinkBundleImport, LinkHost, LinkHostError, LinkHostOptions, LinkHostResult,
    LinkOfferOptions, LinkRequestHook, LinkedHostedApp, NewDeviceLink, PeerAccess, PeerApps,
    PeerConsent, PeerCore, PeerDeviceLink, PeerDeviceOptions, PeerError, PeerFinding,
    PeerGroupsSnapshot, PeerInvites, PeerLimits, PeerOptions, PeerProfile, PeerRelayOptions,
    PeerSettings, PeerSigner, PeerSnapshot, PeerSyncOptions, ProfilePatch, ProfileUpdateError,
    RequestsAnswer, ScopedError, ScopedPeer, SettingLock, SettingLocks, SettingName, SettingsPatch,
    VersionNotice, WipePort, ERASE_WINDOW_MS, PEER_CORE_APP,
};
pub use core::{
    CarrierReceipt, ChatCarrierEnvelope, ChatCursor, ChatDeleteScope, ChatDeletion, ChatEdited,
    ChatError, ChatErrorCode, ChatEvent, ChatListener, ChatMessageStatus, ChatPage, ChatReaction,
    ChatReceiver, ChatReply, ChatReplyState, ChatSendInput, Ciphertext, CiphertextCarrier,
    OpenedChat, OpenedItem, PeerChat, PeerChatOptions, PeerChatSnapshot, SealOutput, SealPort,
    SealStatus, SealedState, SealedThread, StoredChatMessage, ThreadSummary, CHAT_CONTENT_TYPE,
    CHAT_UNREAD_SCAN,
};
pub use core::{
    GroupInviteResult, OutboxChangeHook, OutboxChanged, OutboxCounts, OutboxDelivery, OutboxDraft,
    OutboxError, OutboxFailure, OutboxFailureHook, OutboxFilter, OutboxItem, OutboxKind,
    OutboxPage, OutboxStatus, PeerOutbox,
};
pub use core::{InboxUndo, PeerInbox, PeerNotifications};
pub use core::{JoinedApp, PreparedItem, RelayUse};
pub use core::{PeerShares, ShareCounts, ShareDraft, ShareFailure, ShareFilter};
pub use core::{StorageKind, StorageKindUsage, StorageReport, StorageReportError};
pub use ids::RandomIds;
#[cfg(feature = "iroh")]
pub use iroh_transport::{
    load_or_create_key, open_iroh_peer, open_iroh_transport, IrohAddressBook, IrohPeer,
    IrohTransport, IrohTransportRuntime,
};
pub use ports::{
    Cancel, CancelOnDrop, Clock, DialError, DialErrorKind, IdSource, ReachableHandler,
    StatusHandler, Stream, StreamHandler, Transport, TransportStatus,
};
