//! the response envelope every api call returns.
//!
//! `{ success, message, data, errors }`, serialized exactly as freqhole's
//! clients already read it. `errors` follows RFC 9457: a stable `error_type`
//! for programs and a readable title and detail for people.

use crate::error::StoreError;
use crate::i18n::Refusal;
use serde::{Deserialize, Serialize};
use zod_gen_derive::ZodSchema;

/// one structured error. `error_type` is a snake_case identifier clients can
/// match on (for example `"duplicate_song"` or `"username_taken"`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ZodSchema)]
pub struct ErrorDetail {
    pub error_type: String,
    /// short, human-readable summary
    pub title: String,
    /// specific explanation of this occurrence
    pub detail: String,
}

impl ErrorDetail {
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

    /// the response detail for a refusal: its stable code, the friendly
    /// english message from the catalog, and the specific error text.
    pub fn from_refusal(error: &impl Refusal) -> Self {
        Self::new(error.error_type(), error.message(), error.to_string())
    }
}

impl From<sqlx::Error> for ErrorDetail {
    fn from(err: sqlx::Error) -> Self {
        Self::new("database_error", "Database Error", err.to_string())
    }
}

impl From<serde_json::Error> for ErrorDetail {
    fn from(err: serde_json::Error) -> Self {
        Self::new(
            "serialization_error",
            "Serialization Error",
            err.to_string(),
        )
    }
}

impl From<StoreError> for ErrorDetail {
    fn from(err: StoreError) -> Self {
        Self::new("auth_store_error", "Auth Store Error", err.to_string())
    }
}

/// the standard response of every api function.
#[derive(Debug, Clone, Serialize)]
pub struct ApiResponse<T> {
    pub success: bool,
    /// human-readable message describing the result
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<T>,
    /// empty on success
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub errors: Vec<ErrorDetail>,
}

impl<T> ApiResponse<T> {
    pub fn success(message: impl Into<String>, data: T) -> Self {
        Self {
            success: true,
            message: message.into(),
            data: Some(data),
            errors: vec![],
        }
    }

    pub fn failure(message: impl Into<String>, errors: Vec<ErrorDetail>) -> Self {
        Self {
            success: false,
            message: message.into(),
            data: None,
            errors,
        }
    }

    pub fn is_success(&self) -> bool {
        self.success
    }

    pub fn is_failure(&self) -> bool {
        !self.success
    }

    pub fn data(&self) -> Option<&T> {
        self.data.as_ref()
    }

    pub fn errors(&self) -> &[ErrorDetail] {
        &self.errors
    }

    pub fn into_result(self) -> Result<T, Vec<ErrorDetail>> {
        if self.success {
            self.data.ok_or_else(Vec::new)
        } else {
            Err(self.errors)
        }
    }

    pub fn map<U, F>(self, f: F) -> ApiResponse<U>
    where
        F: FnOnce(T) -> U,
    {
        ApiResponse {
            success: self.success,
            message: self.message,
            data: self.data.map(f),
            errors: self.errors,
        }
    }
}

impl<T: Default> ApiResponse<T> {
    pub fn success_default(message: impl Into<String>) -> Self {
        Self::success(message, T::default())
    }
}

impl ApiResponse<()> {
    pub fn success_unit(message: impl Into<String>) -> Self {
        Self::success(message, ())
    }
}

/// turn a haruspex result into a response. every refusal carries a stable
/// `error_type`, a Fluent `message_key` and english text from haruspex's own
/// catalog (see [`Refusal`]), so one conversion serves all of them and a
/// handler never spells an error message out.
pub trait Respond<T> {
    /// success with `ok` as the message, or a failure built from the refusal.
    fn respond(self, ok: &str) -> ApiResponse<T>;
    /// like `respond`, with a success message that depends on the data.
    fn respond_with(self, ok: impl FnOnce(&T) -> String) -> ApiResponse<T>;
}

impl<T, E: Refusal> Respond<T> for Result<T, E> {
    fn respond(self, ok: &str) -> ApiResponse<T> {
        self.respond_with(|_| ok.to_string())
    }

    fn respond_with(self, ok: impl FnOnce(&T) -> String) -> ApiResponse<T> {
        match self {
            Ok(data) => ApiResponse::success(ok(&data), data),
            Err(error) => {
                ApiResponse::failure(error.message(), vec![ErrorDetail::from_refusal(&error)])
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::AccountManagementError;
    use serde_json::json;

    #[test]
    fn success_and_failure_serialize_the_json_clients_read() {
        let ok = serde_json::to_value(ApiResponse::success("done", 42)).unwrap();
        assert_eq!(
            ok,
            json!({ "success": true, "message": "done", "data": 42 })
        );

        let failed: ApiResponse<i32> =
            ApiResponse::failure("nope", vec![ErrorDetail::new("test", "Test", "details")]);
        assert_eq!(
            serde_json::to_value(failed).unwrap(),
            json!({
                "success": false,
                "message": "nope",
                "errors": [{ "error_type": "test", "title": "Test", "detail": "details" }]
            })
        );
    }

    #[test]
    fn a_refusal_becomes_a_failure_with_code_and_english_text() {
        let response: ApiResponse<()> =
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

    #[test]
    fn into_result_and_map() {
        assert_eq!(
            ApiResponse::success("ok", 2).map(|n| n * 2).into_result(),
            Ok(4)
        );
        let failed: ApiResponse<i32> =
            ApiResponse::failure("bad", vec![ErrorDetail::new("t", "T", "d")]);
        assert_eq!(failed.into_result().unwrap_err().len(), 1);
    }
}
