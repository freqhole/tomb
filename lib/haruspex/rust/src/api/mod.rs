//! the api contract haruspex shares with every app: the response envelope,
//! the caller, route metadata and (per domain) the wire types and handlers.
//!
//! transport-agnostic: http, websockets, domain sockets, a tauri bridge and
//! iroh all hand a [`Caller`] and a json body to a handler and get an
//! [`ApiResponse`] back.

pub mod guard;
pub mod invites;
pub mod knocks;
pub mod passkeys;
pub mod peers;
pub mod profile;
mod support;
pub mod users;
pub mod wire;

pub use support::account_view::AccountView;
pub use support::admin_commands::{admin_commands, AdminAuth, AdminCommandInfo};
pub use support::caller::{parse_wire_id, wire_id, Caller};
pub use support::helpers::{
    bad_request, decode, decode_or_default, forbidden, internal, parse_role, to_value, JsonResponse,
};
pub use support::response::{ApiResponse, ErrorDetail, Respond};
pub use support::route::{Method, RouteAuth, RouteDomain, RouteInfo};

/// the alpn reserved for serving this api over iroh without riding an
/// application's own alpn. nothing listens on it yet.
pub const ALPN: &[u8] = b"haruspex/1";
