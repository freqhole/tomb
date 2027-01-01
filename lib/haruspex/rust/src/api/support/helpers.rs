//! plumbing every json handler shares: decode a body, answer a failure, turn a
//! typed response into a json one.

use super::response::{ApiResponse, ErrorDetail};
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;

pub type JsonResponse = ApiResponse<Value>;

pub fn bad_request(detail: impl Into<String>) -> JsonResponse {
    ApiResponse::failure(
        "bad request",
        vec![ErrorDetail::new("bad_request", "bad request", detail)],
    )
}

pub fn internal(detail: impl Into<String>) -> JsonResponse {
    ApiResponse::failure(
        "internal error",
        vec![ErrorDetail::new("internal_error", "internal error", detail)],
    )
}

pub fn forbidden(detail: impl Into<String>) -> JsonResponse {
    ApiResponse::failure(
        "forbidden",
        vec![ErrorDetail::new("forbidden", "forbidden", detail)],
    )
}

/// decode a request body, or answer `bad_request`.
pub fn decode<T: DeserializeOwned>(args: Value) -> Result<T, JsonResponse> {
    serde_json::from_value(args).map_err(|error| bad_request(error.to_string()))
}

/// like [`decode`], with a missing (`null`) body meaning the default request.
pub fn decode_or_default<T: DeserializeOwned + Default>(args: Value) -> Result<T, JsonResponse> {
    if args.is_null() {
        Ok(T::default())
    } else {
        decode(args)
    }
}

/// a client's role name, or `bad_request` naming the roles it may use.
pub fn parse_role(role: &str) -> Result<crate::acl::Role, JsonResponse> {
    role.parse::<crate::acl::Role>().map_err(|_| {
        bad_request(format!(
            "invalid role '{role}': expected root, admin, member, or viewer"
        ))
    })
}

/// a typed response as a json one.
pub fn to_value<T: Serialize>(response: ApiResponse<T>) -> JsonResponse {
    let ApiResponse {
        success,
        message,
        data,
        errors,
    } = response;
    let data = match data.map(serde_json::to_value).transpose() {
        Ok(data) => data,
        Err(error) => return internal(format!("serialize failed: {error}")),
    };
    ApiResponse {
        success,
        message,
        data,
        errors,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize, Default, PartialEq, Debug)]
    struct Body {
        count: Option<u32>,
    }

    #[test]
    fn a_null_body_is_the_default_and_a_bad_one_is_a_bad_request() {
        assert_eq!(
            decode_or_default::<Body>(Value::Null).unwrap(),
            Body::default()
        );
        let refused = decode::<Body>(serde_json::json!({ "count": "x" })).unwrap_err();
        assert_eq!(refused.errors[0].error_type, "bad_request");
    }

    #[test]
    fn to_value_keeps_the_message_and_serializes_the_data() {
        let value = to_value(ApiResponse::success("ok", vec![1, 2]));
        assert_eq!(value.message, "ok");
        assert_eq!(value.data, Some(serde_json::json!([1, 2])));
    }
}
