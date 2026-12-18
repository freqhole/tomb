//! the api contract haruspex shares with every app: the response envelope,
//! the caller, route metadata and (per domain) the wire types and handlers.
//!
//! transport-agnostic: http, websockets, domain sockets, a tauri bridge and
//! iroh all hand a [`Caller`] and a json body to a handler and get an
//! [`ApiResponse`] back.

mod account_view;
mod admin_commands;
mod caller;
pub mod guard;
mod helpers;
pub mod invites;
pub mod knocks;
pub mod passkeys;
pub mod peers;
pub mod profile;
mod response;
mod route;
pub mod users;
pub mod wire;

pub use account_view::AccountView;
pub use admin_commands::{admin_commands, AdminAuth, AdminCommandInfo};
pub use caller::{parse_wire_id, wire_id, Caller};
pub use helpers::{
    bad_request, decode, decode_or_default, forbidden, internal, parse_role, to_value, JsonResponse,
};
pub use response::{ApiResponse, ErrorDetail, Respond};
pub use route::{Method, RouteAuth, RouteDomain, RouteInfo};

/// the alpn reserved for serving this api over iroh without riding an
/// application's own alpn. nothing listens on it yet.
pub const ALPN: &[u8] = b"haruspex/1";
