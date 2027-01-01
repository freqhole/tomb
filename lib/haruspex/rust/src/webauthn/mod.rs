//! webauthn ceremony handlers (feature `webauthn`), wrapping `webauthn-rs`.
//!
//! see `ceremony`'s module docs for the full design (invite-code linkage,
//! node linking) and `PasskeyBackend` for the provider boundary. grounded in
//! grimoire's real `offal/auth/webauthn_p2p.rs` (the direct ancestor of this
//! module, per PHASE_4_HARUSPEX_RUST.md) and `users/webauthn.rs` (read-only
//! research, not modified).

mod backend;
pub mod ceremony;
pub mod passkey;
mod rp;

pub use backend::{PasskeyBackend, RegisteredPasskey};
pub use ceremony::{
    LoginFinishOutcome, RegisterFinishOutcome, RegisterStartArgs, WebauthnCeremony, WebauthnError,
};
pub use passkey::{PasskeyError, PasskeyOrigin, PasskeyService, RegisterStart, RegistrationPolicy};

#[cfg(test)]
mod tests;
