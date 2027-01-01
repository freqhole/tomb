//! english text for haruspex's own messages, from the same Fluent catalog the
//! typescript clients localize with (`rust/i18n/en-US/haruspex.ftl`).
//!
//! this is the fallback a server puts in a response next to the stable
//! `message_key`, so a client that cannot localize still shows something
//! readable. it reads simple `key = text` messages; messages that take
//! arguments are for the clients' real Fluent runtime.

use std::collections::HashMap;
use std::sync::OnceLock;

const CATALOG: &str = include_str!("../i18n/en-US/haruspex.ftl");

fn messages() -> &'static HashMap<&'static str, &'static str> {
    static MESSAGES: OnceLock<HashMap<&'static str, &'static str>> = OnceLock::new();
    MESSAGES.get_or_init(|| {
        CATALOG
            .lines()
            .filter(|line| !line.starts_with('#') && !line.starts_with(' '))
            .filter_map(|line| line.split_once(" = "))
            .map(|(key, text)| (key.trim(), text.trim()))
            .collect()
    })
}

/// the english text for a message key, or the key itself when the catalog has
/// no such message (so a missing message is visible rather than empty).
pub fn english(key: &str) -> String {
    messages()
        .get(key)
        .map_or_else(|| key.to_string(), |text| text.to_string())
}

/// whether the catalog has a message for `key`.
pub fn has_message(key: &str) -> bool {
    messages().contains_key(key)
}

/// a refusal any haruspex feature can return: a stable code for programs, a
/// Fluent key for people, and the english text for clients that cannot
/// localize. implemented by every `*ManagementError` and the auth errors, so a
/// transport maps all of them the same way.
pub trait Refusal: std::error::Error {
    /// stable snake_case code, safe for clients to match on.
    fn error_type(&self) -> &'static str;
    /// key of the Fluent message that explains this to a person.
    fn message_key(&self) -> &'static str;
    /// the english message for `message_key`.
    fn message(&self) -> String {
        english(self.message_key())
    }
}

macro_rules! refusal {
    ($($error:ty),+ $(,)?) => {$(
        impl Refusal for $error {
            fn error_type(&self) -> &'static str {
                <$error>::error_type(self)
            }
            fn message_key(&self) -> &'static str {
                <$error>::message_key(self)
            }
        }
    )+};
}

refusal!(
    crate::account::AccountManagementError,
    crate::invite::InviteManagementError,
    crate::device::DeviceManagementError,
    crate::knock::KnockManagementError,
    crate::auth::AuthFailure,
    crate::auth::ApiKeyError,
);

#[cfg(feature = "webauthn")]
refusal!(crate::webauthn::PasskeyError);

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::AccountManagementError;

    #[test]
    fn english_reads_the_catalog_and_shows_missing_keys() {
        assert_eq!(english("error-forbidden"), "you are not allowed to do that");
        assert_eq!(english("error-no-such-thing"), "error-no-such-thing");
        assert!(has_message("error-username-taken"));
        assert!(!has_message("error-no-such-thing"));
    }

    #[test]
    fn a_refusal_carries_code_key_and_text() {
        let error = AccountManagementError::UsernameTaken;
        assert_eq!(Refusal::error_type(&error), "username_taken");
        assert_eq!(Refusal::message_key(&error), "error-username-taken");
        assert_eq!(Refusal::message(&error), "that username is already taken");
    }

    #[test]
    fn every_error_key_in_the_catalog_has_a_message() {
        for key in messages().keys().filter(|key| key.starts_with("error-")) {
            assert!(!english(key).is_empty(), "{key}");
        }
    }
}
