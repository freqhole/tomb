//! turn a haruspex result into grimoire's response.
//!
//! every haruspex refusal carries a stable `error_type`, a Fluent
//! `message_key` and english text from haruspex's own catalog (see
//! `haruspex::i18n::Refusal`), so one conversion serves all of them and a
//! handler never spells an error message out.

use crate::error::ErrorDetail;
use crate::response::GrimoireResponse;
use haruspex::i18n::Refusal;

/// the response detail for a refusal: the stable code, the friendly english
/// message, and the specific error text.
pub(crate) fn refusal_detail(error: &impl Refusal) -> ErrorDetail {
    ErrorDetail::new(error.error_type(), error.message(), error.to_string())
}

pub(crate) trait Respond<T> {
    /// success with `ok` as the message, or a failure built from the refusal.
    fn respond(self, ok: &str) -> GrimoireResponse<T>;
    /// like `respond`, with a success message that depends on the data.
    fn respond_with(self, ok: impl FnOnce(&T) -> String) -> GrimoireResponse<T>;
}

impl<T, E: Refusal> Respond<T> for Result<T, E> {
    fn respond(self, ok: &str) -> GrimoireResponse<T> {
        self.respond_with(|_| ok.to_string())
    }

    fn respond_with(self, ok: impl FnOnce(&T) -> String) -> GrimoireResponse<T> {
        match self {
            Ok(data) => GrimoireResponse::success(ok(&data), data),
            Err(error) => GrimoireResponse::failure(error.message(), vec![refusal_detail(&error)]),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use haruspex::account::AccountManagementError;

    #[test]
    fn a_refusal_becomes_a_failure_with_code_and_english_text() {
        let response: GrimoireResponse<()> =
            Err::<(), _>(AccountManagementError::NotAuthorized).respond("done");
        assert!(!response.success);
        assert_eq!(response.message, "you are not allowed to do that");
        assert_eq!(response.errors[0].error_type, "forbidden");
        assert_eq!(response.errors[0].detail, "not authorized");
    }

    #[test]
    fn success_messages_can_use_the_data() {
        let response = Ok::<_, AccountManagementError>(vec![1, 2])
            .respond_with(|v| format!("found {}", v.len()));
        assert_eq!(response.message, "found 2");
        assert_eq!(response.data, Some(vec![1, 2]));
    }
}
