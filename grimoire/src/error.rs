//! error handling for grimoire

use serde::{Deserialize, Serialize};
use thiserror::Error;
use zod_gen_derive::ZodSchema;

/// setup wizard step identifiers
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum SetupStep {
    Directories,
    Config,
    Database,
    Wordlist,
    User,
    ApiKey,
    InviteCode,
    Scan,
}

impl std::fmt::Display for SetupStep {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SetupStep::Directories => write!(f, "directories"),
            SetupStep::Config => write!(f, "config"),
            SetupStep::Database => write!(f, "database"),
            SetupStep::Wordlist => write!(f, "wordlist"),
            SetupStep::User => write!(f, "user"),
            SetupStep::ApiKey => write!(f, "api_key"),
            SetupStep::InviteCode => write!(f, "invite_code"),
            SetupStep::Scan => write!(f, "scan"),
        }
    }
}

/// main error type for grimoire operations
#[derive(Error, Debug)]
pub enum GrimoireError {
    #[error("database error: {0}")]
    Database(#[from] sqlx::Error),

    #[error("database not found: {0}")]
    DatabaseNotFound(String),

    #[error("configuration error: {0}")]
    ConfigError(#[from] crate::config::ConfigError),

    #[error("migration error: {0}")]
    Migration(#[from] sqlx::migrate::MigrateError),

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("serialization error: {0}")]
    Serialization(#[from] serde_json::Error),

    #[error("media blob not found: {id}")]
    MediaBlobNotFound { id: String },

    #[error("song not found: {id}")]
    SongNotFound { id: String },

    #[error("artist not found: {id}")]
    ArtistNotFound { id: String },

    #[error("album not found: {id}")]
    AlbumNotFound { id: String },

    #[error("playlist not found: {id}")]
    PlaylistNotFound { id: String },

    #[error("song {song_id} not found in playlist {playlist_id}")]
    SongNotInPlaylist {
        song_id: String,
        playlist_id: String,
    },

    #[error("genre not found: {id}")]
    GenreNotFound { id: String },

    #[error("video not found: {id}")]
    VideoNotFound { id: String },

    #[error("video series not found: {id}")]
    VideoSeriesNotFound { id: String },

    #[error("video season not found: {id}")]
    VideoSeasonNotFound { id: String },

    #[error("invalid entity type: {entity_type}")]
    InvalidEntityType { entity_type: String },

    #[error("tag not found: {id}")]
    TagNotFound { id: String },

    #[error("file already exists: {path}")]
    FileExists { path: String },

    #[error("invalid file format: {reason}")]
    InvalidFormat { reason: String },

    #[error("metadata extraction failed: {reason}")]
    MetadataExtraction { reason: String },

    #[error("thumbnail generation failed: {reason}")]
    ThumbnailGeneration { reason: String },

    #[error("ffmpeg failed: {reason}")]
    FfmpegFailed { reason: String },

    #[error("could not process image: {reason}")]
    ImageDecodeFailed { reason: String },

    #[error("validation error: {field} - {message}")]
    Validation { field: String, message: String },

    #[error("registered library source is unavailable: {reason}")]
    LibrarySourceUnavailable { reason: String },

    #[error("processing failed: {message}")]
    ProcessingFailed { message: String },

    #[error("musicbrainz api error: {0}")]
    MusicBrainzApi(String),

    #[error("musicbrainz rate limit exceeded")]
    MusicBrainzRateLimit,

    #[error("musicbrainz configuration error: {0}")]
    MusicBrainzConfig(String),

    #[error("musicbrainz timeout")]
    MusicBrainzTimeout,

    #[error("musicbrainz no results found")]
    MusicBrainzNoResults,

    #[error("http request failed: {0}")]
    HttpRequest(String),

    #[error("analytics error: {0}")]
    Analytics(String),

    #[error("invalid event type: {0}")]
    InvalidEventType(String),

    #[error("invalid event data: {0}")]
    InvalidEventData(String),

    #[error("setup failed at {step}: {message}")]
    SetupFailed { step: SetupStep, message: String },

    #[error("duplicate song: {blob_id}")]
    DuplicateSong { blob_id: String },

    #[error("file not found: {path}")]
    FileNotFound { path: String },

    // federation errors
    #[error("federation auth failed: {message}")]
    FederationAuthFailed { message: String },

    #[error("federation token refresh failed: {message}")]
    FederationTokenRefreshFailed { message: String },

    /// transient p2p failure (connection/timeout related) - safe to retry.
    #[error("federation api error: {message}")]
    FederationApiError { message: String },

    /// peer explicitly refused the request (not an auth issue, not a timeout) -
    /// e.g. the peer's own service-side check said no. permanent, not retryable.
    #[error("peer {peer_id} rejected request: {reason}")]
    PeerRejected { peer_id: String, reason: String },

    /// the peer responded, but not in a shape our protocol expects (response id
    /// mismatch, unexpected response variant, ALPN/handshake incompatibility).
    /// permanent, not retryable - a different peer version won't fix itself by
    /// retrying the same request.
    #[error("peer protocol mismatch: {reason}")]
    PeerProtocolMismatch { reason: String },

    #[error("peer {peer} unauthorized to access blob {blake3}")]
    PeerUnauthorized { peer: String, blake3: String },

    /// peer confirmed (structurally, not just via a generic error string) that
    /// it does not have this blob at all - e.g. iroh-blobs reported an eof
    /// reading the blob header, or a not-found chunk/parent. permanent, don't
    /// retry against this peer for this blob. `blake3` is usually the blake3
    /// hash that was requested, but a couple of call sites (on-demand
    /// blake3 computation, which fails before a blake3 hash exists) reuse this
    /// variant with the blob's sha256 `blob_id` instead - both are "the
    /// identifier we asked the peer about", just from different id spaces.
    #[error("peer {peer} does not have blob {blake3}")]
    BlobNotFoundOnPeer { peer: String, blake3: String },

    /// a peer sent data that didn't match the requested blake3 hash (bao-tree
    /// leaf/parent hash mismatch). either a bug on the peer's end or a
    /// malicious peer - permanent, and worth flagging loudly since it's a
    /// stronger signal than an ordinary transfer failure.
    #[error("blob verification failed for {blake3}: {reason}")]
    BlobVerificationFailed { blake3: String, reason: String },

    /// this node's own iroh-blobs store stopped answering (shut down, or its
    /// internal database task died), so nothing can be downloaded into it.
    /// not the peer's fault, and retrying won't help - only an app restart
    /// reopens the store. `reason` is the underlying store error, kept for
    /// logs; the display text is aimed at end users.
    #[error(
        "freqhole's local media storage stopped working, so songs and videos can't be downloaded right now. please restart freqhole to fix it."
    )]
    LocalBlobStoreUnavailable { reason: String },

    #[error("federation not configured")]
    FederationNotConfigured,

    #[error("federation credentials not found")]
    FederationCredentialsNotFound,

    #[error("federation credentials invalid: {message}")]
    FederationCredentialsInvalid { message: String },

    #[error("knock request not found: {id}")]
    KnockNotFound { id: String },

    #[error("knock already processed: {id}")]
    KnockAlreadyProcessed { id: String },

    // dispatch/auth errors (used by offal layer)
    #[error("unauthorized: authentication required")]
    Unauthorized,

    #[error("forbidden: {message}")]
    Forbidden { message: String },

    #[error("bad request: {message}")]
    BadRequest { message: String },

    #[error("route not found: {path}")]
    RouteNotFound { path: String },

    #[error("blob {blob_id} is not a rendition (type: {blob_type})")]
    NotARendition { blob_id: String, blob_type: String },

    #[error(
        "migration {version} was changed after it was applied to this database; \
         refusing to start. restore a backup from before the change or see \
         cli/tests/README.md (fixing \"migration N was previously applied but has been modified\")"
    )]
    MigrationChecksumMismatch { version: i64 },

    #[error(
        "migration rolled back: it left {count} new foreign key violation(s), for example {sample}"
    )]
    MigrationForeignKeyViolations { count: usize, sample: String },

    #[error("backup failed: {message}")]
    BackupFailed { message: String },

    #[error("restore refused: {message}")]
    RestoreRefused { message: String },
}

/// result type alias for grimoire operations
pub type GrimoireResult<T> = Result<T, GrimoireError>;

impl GrimoireError {
    /// Get the error type identifier for RFC 9457 compatibility
    /// Auto-derives from variant name (e.g., DatabaseNotFound -> database_not_found)
    pub fn error_type(&self) -> String {
        // Use Debug formatting to get variant name, then convert to snake_case
        let debug_str = format!("{:?}", self);
        let variant_name = debug_str
            .split(['(', '{'])
            .next()
            .unwrap_or(&debug_str)
            .trim();

        to_snake_case(variant_name)
    }

    /// check if this error type should trigger a retry
    ///
    /// deterministic errors (duplicate, not found, validation) should not retry.
    /// transient errors (database timeout, network) may succeed on retry.
    pub fn is_retryable(&self) -> bool {
        match self {
            // deterministic errors - will always fail
            GrimoireError::DuplicateSong { .. } => false,
            GrimoireError::FileNotFound { .. } => false,
            GrimoireError::FileExists { .. } => false,
            GrimoireError::SongNotFound { .. } => false,
            GrimoireError::MediaBlobNotFound { .. } => false,
            GrimoireError::AlbumNotFound { .. } => false,
            GrimoireError::ArtistNotFound { .. } => false,
            GrimoireError::PlaylistNotFound { .. } => false,
            GrimoireError::SongNotInPlaylist { .. } => false,
            GrimoireError::GenreNotFound { .. } => false,
            GrimoireError::TagNotFound { .. } => false,
            GrimoireError::VideoNotFound { .. } => false,
            GrimoireError::VideoSeriesNotFound { .. } => false,
            GrimoireError::VideoSeasonNotFound { .. } => false,
            GrimoireError::InvalidEntityType { .. } => false,
            GrimoireError::DatabaseNotFound(_) => false,
            GrimoireError::Validation { .. } => false,
            GrimoireError::LibrarySourceUnavailable { .. } => false,
            GrimoireError::InvalidFormat { .. } => false,
            GrimoireError::InvalidEventType(_) => false,
            GrimoireError::InvalidEventData(_) => false,
            GrimoireError::ConfigError(_) => false,
            GrimoireError::Migration(_) => false, // schema issues are deterministic
            GrimoireError::Serialization(_) => false,
            GrimoireError::MetadataExtraction { .. } => false,
            GrimoireError::ThumbnailGeneration { .. } => false,
            GrimoireError::SetupFailed { .. } => false,
            GrimoireError::MusicBrainzConfig(_) => false,
            GrimoireError::MusicBrainzNoResults => false,
            GrimoireError::FfmpegFailed { .. } => false,
            GrimoireError::ImageDecodeFailed { .. } => false,
            // transient errors - might succeed on retry
            GrimoireError::Database(_) => true,
            GrimoireError::Io(_) => true,
            GrimoireError::HttpRequest(_) => true,
            GrimoireError::MusicBrainzApi(_) => true,
            GrimoireError::MusicBrainzRateLimit => true,
            GrimoireError::MusicBrainzTimeout => true,
            GrimoireError::Analytics(_) => true,
            GrimoireError::ProcessingFailed { .. } => true, // generic, assume transient
            // federation errors
            GrimoireError::FederationAuthFailed { .. } => false, // bad credentials
            GrimoireError::FederationTokenRefreshFailed { .. } => true, // token may have expired
            GrimoireError::FederationApiError { .. } => true,    // network issues
            GrimoireError::PeerRejected { .. } => false,         // peer said no - permanent
            GrimoireError::PeerProtocolMismatch { .. } => false, // incompatible peer - permanent
            GrimoireError::PeerUnauthorized { .. } => false,     // needs knock, not retry
            GrimoireError::BlobNotFoundOnPeer { .. } => false,   // peer confirmed it has nothing
            GrimoireError::BlobVerificationFailed { .. } => false, // corrupt/malicious, retrying won't fix it
            GrimoireError::LocalBlobStoreUnavailable { .. } => false, // needs an app restart
            GrimoireError::FederationNotConfigured => false,
            GrimoireError::FederationCredentialsNotFound => false,
            GrimoireError::FederationCredentialsInvalid { .. } => false,
            // knock errors
            GrimoireError::KnockNotFound { .. } => false,
            GrimoireError::KnockAlreadyProcessed { .. } => false,
            // dispatch/auth errors
            GrimoireError::Unauthorized => false,
            GrimoireError::Forbidden { .. } => false,
            GrimoireError::BadRequest { .. } => false,
            GrimoireError::RouteNotFound { .. } => false,
            GrimoireError::NotARendition { .. } => false,
            GrimoireError::MigrationChecksumMismatch { .. } => false,
            GrimoireError::MigrationForeignKeyViolations { .. } => false,
            GrimoireError::BackupFailed { .. } => false,
            GrimoireError::RestoreRefused { .. } => false,
        }
    }

    /// get HTTP status code for this error (used by transports)
    pub fn status_code(&self) -> u16 {
        match self {
            GrimoireError::Unauthorized => 401,
            GrimoireError::Forbidden { .. } => 403,
            GrimoireError::RouteNotFound { .. } => 404,
            GrimoireError::BadRequest { .. } => 400,
            GrimoireError::Validation { .. } => 400,
            GrimoireError::LibrarySourceUnavailable { .. } => 409,
            GrimoireError::InvalidFormat { .. } => 400,
            GrimoireError::Serialization(_) => 400,
            GrimoireError::InvalidEntityType { .. } => 400,
            GrimoireError::NotARendition { .. } => 400,
            GrimoireError::FfmpegFailed { .. } => 422,
            GrimoireError::ImageDecodeFailed { .. } => 422,
            // not found errors
            GrimoireError::SongNotFound { .. }
            | GrimoireError::AlbumNotFound { .. }
            | GrimoireError::ArtistNotFound { .. }
            | GrimoireError::PlaylistNotFound { .. }
            | GrimoireError::GenreNotFound { .. }
            | GrimoireError::TagNotFound { .. }
            | GrimoireError::MediaBlobNotFound { .. }
            | GrimoireError::KnockNotFound { .. }
            | GrimoireError::VideoNotFound { .. }
            | GrimoireError::VideoSeriesNotFound { .. }
            | GrimoireError::VideoSeasonNotFound { .. }
            | GrimoireError::FileNotFound { .. } => 404,
            // peer auth — client can react by showing knock message
            GrimoireError::PeerUnauthorized { .. } => 403,
            GrimoireError::PeerRejected { .. } => 409,
            GrimoireError::PeerProtocolMismatch { .. } => 400,
            GrimoireError::BlobNotFoundOnPeer { .. } => 404,
            GrimoireError::BlobVerificationFailed { .. } => 422,
            GrimoireError::LocalBlobStoreUnavailable { .. } => 503,
            // everything else is internal error
            _ => 500,
        }
    }
}

/// Convert PascalCase/camelCase to snake_case
fn to_snake_case(s: &str) -> String {
    let mut result = String::new();
    let chars = s.chars().peekable();

    for ch in chars {
        if ch.is_uppercase() {
            if !result.is_empty() {
                result.push('_');
            }
            result.push(ch.to_ascii_lowercase());
        } else {
            result.push(ch);
        }
    }

    result
}

impl From<lofty::error::FileParseError> for GrimoireError {
    fn from(err: lofty::error::FileParseError) -> Self {
        GrimoireError::MetadataExtraction {
            reason: err.to_string(),
        }
    }
}

impl From<image::ImageError> for GrimoireError {
    fn from(err: image::ImageError) -> Self {
        GrimoireError::ThumbnailGeneration {
            reason: err.to_string(),
        }
    }
}

impl From<reqwest::Error> for GrimoireError {
    fn from(err: reqwest::Error) -> Self {
        GrimoireError::HttpRequest(err.to_string())
    }
}

// ============================================================================
// Error Details (RFC 9457 style)
// ============================================================================

/// RFC 9457-style error object for structured error responses
///
/// this is the standard error structure used across all API responses and job failures.
/// the `error_type` field is a snake_case identifier that clients can use for programmatic
/// error handling (e.g., "duplicate_song", "file_not_found", "validation_error").
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ZodSchema)]
pub struct ErrorDetail {
    /// error type identifier (snake_case, e.g., "duplicate_song", "validation_error")
    /// this is the primary field for programmatic error detection
    pub error_type: String,
    /// short, human-readable summary (title case)
    pub title: String,
    /// specific explanation of this error occurrence
    pub detail: String,
}

impl ErrorDetail {
    /// Create a new error detail
    pub fn new(
        error_type: impl Into<String>,
        title: impl Into<String>,
        detail: impl Into<String>,
    ) -> Self {
        Self {
            error_type: error_type.into(),
            title: title.into(),
            detail: detail.into(),
        }
    }
}

impl From<&GrimoireError> for ErrorDetail {
    fn from(err: &GrimoireError) -> Self {
        let error_type = err.error_type();
        let title = error_type_to_title(&error_type);
        let detail = err.to_string();

        Self {
            error_type,
            title,
            detail,
        }
    }
}

impl From<GrimoireError> for ErrorDetail {
    fn from(err: GrimoireError) -> Self {
        Self::from(&err)
    }
}

impl From<sqlx::Error> for ErrorDetail {
    fn from(err: sqlx::Error) -> Self {
        ErrorDetail {
            error_type: "database_error".to_string(),
            title: "Database Error".to_string(),
            detail: err.to_string(),
        }
    }
}

impl From<crate::jobs::JobError> for ErrorDetail {
    fn from(err: crate::jobs::JobError) -> Self {
        let error_type = err.error_type();
        let title = error_type_to_title(&error_type);
        ErrorDetail {
            error_type,
            title,
            detail: err.to_string(),
        }
    }
}

impl From<serde_json::Error> for ErrorDetail {
    fn from(err: serde_json::Error) -> Self {
        ErrorDetail {
            error_type: "serialization_error".to_string(),
            title: "Serialization Error".to_string(),
            detail: err.to_string(),
        }
    }
}

impl From<crate::wordlist::ManagementWordlistError> for ErrorDetail {
    fn from(err: crate::wordlist::ManagementWordlistError) -> Self {
        ErrorDetail {
            error_type: "wordlist_error".to_string(),
            title: "Wordlist Error".to_string(),
            detail: err.to_string(),
        }
    }
}

impl From<image::ImageError> for ErrorDetail {
    fn from(err: image::ImageError) -> Self {
        ErrorDetail {
            error_type: "image_error".to_string(),
            title: "Image Error".to_string(),
            detail: err.to_string(),
        }
    }
}

impl From<haruspex::error::StoreError> for ErrorDetail {
    fn from(err: haruspex::error::StoreError) -> Self {
        ErrorDetail {
            error_type: "auth_store_error".to_string(),
            title: "Auth Store Error".to_string(),
            detail: err.to_string(),
        }
    }
}

/// Convert error_type (snake_case) to Title Case
/// Example: "database_not_found" -> "Database Not Found"
fn error_type_to_title(error_type: &str) -> String {
    error_type
        .split('_')
        .map(|word| {
            let mut chars = word.chars();
            match chars.next() {
                None => String::new(),
                Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}
