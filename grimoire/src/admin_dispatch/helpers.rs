//! shared helpers for admin command handlers.
//!
//! kept in a sibling module so each per-domain handler file can `use
//! super::helpers::*` rather than redefining the same bad_request /
//! decode / to_value scaffolding.

use crate::config::{find_config, get_config_path};
use crate::error::ErrorDetail;
use crate::response::GrimoireResponse;
use serde_json::Value as JsonValue;
use std::path::PathBuf;

pub(super) fn forbidden() -> GrimoireResponse<JsonValue> {
    GrimoireResponse::failure(
        "forbidden",
        vec![ErrorDetail::new(
            "forbidden",
            "forbidden",
            "admin role required",
        )],
    )
}

pub(super) fn command_not_found(command: &str) -> GrimoireResponse<JsonValue> {
    GrimoireResponse::failure(
        "admin command not found",
        vec![ErrorDetail::new(
            "command_not_found",
            "admin command not found",
            format!("no handler for command: {}", command),
        )],
    )
}

pub(super) use haruspex::api::{bad_request, decode, internal, to_value};

/// resolve the active config file path. prefers the path captured by
/// `init_config()` (set by tauri/cli/server bootstrap) and falls back to
/// the legacy `./freqhole-config.toml` cwd lookup.
pub(super) fn resolve_config_path() -> Result<PathBuf, crate::config::ConfigError> {
    if let Some(p) = get_config_path() {
        if p.exists() {
            return Ok(p);
        }
    }
    find_config(None)
}

/// require a string field on a JsonValue object
pub(super) fn require_str(
    args: &JsonValue,
    field: &str,
) -> Result<String, GrimoireResponse<JsonValue>> {
    args.get(field)
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| bad_request(format!("missing or non-string field: {}", field)))
}

/// optional string field
pub(super) fn opt_str(args: &JsonValue, field: &str) -> Option<String> {
    args.get(field)
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
}

/// optional bool field
pub(super) fn opt_bool(args: &JsonValue, field: &str) -> Option<bool> {
    args.get(field).and_then(|v| v.as_bool())
}

/// optional i64 field with a fallback
pub(super) fn opt_i64(args: &JsonValue, field: &str, default: i64) -> i64 {
    args.get(field).and_then(|v| v.as_i64()).unwrap_or(default)
}

/// like `to_value` but lets the caller transform `data` into a json
/// shape (useful for tuple-returning service fns).
pub(super) fn map_response_to_json<T>(
    resp: GrimoireResponse<T>,
    f: impl FnOnce(T) -> JsonValue,
) -> GrimoireResponse<JsonValue> {
    GrimoireResponse {
        success: resp.success,
        message: resp.message,
        data: resp.data.map(f),
        errors: resp.errors,
    }
}

/// parse a tag list from args. accepts either a json array of strings
/// or a comma-separated string, matching how the cli's `--tags a,b,c`
/// flag is shaped.
pub(super) fn parse_tag_list(args: &JsonValue) -> Result<Vec<String>, GrimoireResponse<JsonValue>> {
    if let Some(arr) = args.get("tags").and_then(|v| v.as_array()) {
        let mut out = Vec::with_capacity(arr.len());
        for v in arr {
            if let Some(s) = v.as_str() {
                let t = s.trim();
                if !t.is_empty() {
                    out.push(t.to_string());
                }
            }
        }
        if out.is_empty() {
            return Err(bad_request("at least one tag name required"));
        }
        return Ok(out);
    }
    if let Some(s) = args.get("tags").and_then(|v| v.as_str()) {
        let out: Vec<String> = s
            .split(',')
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .collect();
        if out.is_empty() {
            return Err(bad_request("at least one tag name required"));
        }
        return Ok(out);
    }
    Err(bad_request(
        "missing field: tags (array or comma-separated string)",
    ))
}
