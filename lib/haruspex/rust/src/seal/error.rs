//! typed reasons a sealing operation fails. every failure is one of these, never a string match;
//! `code` is the stable snake_case identifier a client matches on.

use std::fmt;

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum SealError {
    /// the suite string is not in the registry (an unknown or retired suite fails closed).
    UnknownSuite(String),
    /// the envelope names a different suite than the thread it is addressed to.
    SuiteMismatch { thread: String, envelope: String },
    /// the bytes are not a well-formed envelope or ticket.
    MalformedEnvelope,
    /// no thread with that id on this device.
    UnknownThread,
    /// a thread with that id already exists on this device.
    ThreadExists,
    /// a credential names a device that is not in the allowed list.
    NotAllowed { device: String },
    /// a credential is malformed, has an unknown version, or does not match its signature key.
    BadCredential,
    /// this device was removed from the thread.
    Removed,
    /// the message belongs to an epoch this device no longer holds keys for.
    PastEpoch,
    /// the message is from a later epoch: this device missed a commit and cannot read yet.
    Behind,
    /// the key for this message is gone because it was already opened (a duplicate delivery).
    AlreadyOpened,
    /// the message failed authentication or decryption.
    Tampered,
    /// a ticket is needed for a device and none was given.
    NoTicket,
    /// the crypto library refused the operation.
    Crypto(String),
    /// the persisted state would grow past the configured cap; the change was not made.
    StateTooLarge,
    /// a commit of this device was refused, or its retries ran out (R4): the change it carried
    /// was not made. assumption (CHAT): the ui catalog key is CHAT-1c's, as for `state_too_large`.
    CommitFailed,
}

impl SealError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::UnknownSuite(_) => "unknown_suite",
            Self::SuiteMismatch { .. } => "suite_mismatch",
            Self::MalformedEnvelope => "malformed_envelope",
            Self::UnknownThread => "unknown_thread",
            Self::ThreadExists => "thread_exists",
            Self::NotAllowed { .. } => "not_allowed",
            Self::BadCredential => "bad_credential",
            Self::Removed => "removed",
            Self::PastEpoch => "past_epoch",
            Self::Behind => "behind",
            Self::AlreadyOpened => "already_opened",
            Self::Tampered => "tampered",
            Self::NoTicket => "no_ticket",
            Self::Crypto(_) => "crypto",
            Self::StateTooLarge => "state_too_large",
            Self::CommitFailed => "commit_failed",
        }
    }
}

impl fmt::Display for SealError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnknownSuite(suite) => write!(f, "unknown suite {suite}"),
            Self::SuiteMismatch { thread, envelope } => {
                write!(
                    f,
                    "envelope suite {envelope} does not match thread suite {thread}"
                )
            }
            Self::MalformedEnvelope => write!(f, "malformed envelope"),
            Self::UnknownThread => write!(f, "unknown thread"),
            Self::ThreadExists => write!(f, "thread already exists"),
            Self::NotAllowed { device } => write!(f, "device {device} is not allowed"),
            Self::BadCredential => write!(f, "bad credential"),
            Self::Removed => write!(f, "removed from the thread"),
            Self::PastEpoch => write!(f, "message is from an epoch no longer held"),
            Self::Behind => write!(f, "a commit was missed"),
            Self::AlreadyOpened => write!(f, "message was already opened"),
            Self::Tampered => write!(f, "message failed authentication"),
            Self::NoTicket => write!(f, "no ticket for a device"),
            Self::Crypto(reason) => write!(f, "crypto error: {reason}"),
            Self::StateTooLarge => write!(f, "the seal state is too large"),
            Self::CommitFailed => write!(f, "a change could not be committed"),
        }
    }
}

impl std::error::Error for SealError {}

/// `{ "code": ..., "message": ... }`, the shape the wasm boundary returns.
impl serde::Serialize for SealError {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let mut out = serializer.serialize_struct("SealError", 2)?;
        out.serialize_field("code", self.code())?;
        out.serialize_field("message", &self.to_string())?;
        out.end()
    }
}
