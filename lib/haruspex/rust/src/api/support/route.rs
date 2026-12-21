//! route metadata: what codegen and every transport read to register and
//! authorize a route.

use crate::acl::Role;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Method {
    GET,
    POST,
    PATCH,
    HEAD,
}

impl Method {
    pub fn as_str(&self) -> &'static str {
        match self {
            Method::GET => "GET",
            Method::POST => "POST",
            Method::PATCH => "PATCH",
            Method::HEAD => "HEAD",
        }
    }
}

/// the name an app gives the domain a route belongs to ("auth", "music").
/// haruspex does not know the app's domains: each app defines its own enum and
/// implements this, so [`RouteInfo`] stays generic over it.
pub trait RouteDomain {
    fn as_str(&self) -> &'static str;
}

impl RouteDomain for &'static str {
    fn as_str(&self) -> &'static str {
        self
    }
}

/// what access a route requires.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", content = "role", rename_all = "snake_case")]
pub enum RouteAuth {
    /// no authentication required (health checks, login, etc.)
    Public,
    /// any authenticated user (equivalent to `Role(Viewer)`)
    Authenticated,
    /// user must have at least the specified role
    Role(Role),
    /// only the resource owner can access (no admin override)
    Owner,
    /// the resource owner, or a user with at least the specified role
    OwnerOr(Role),
}

impl RouteAuth {
    /// the typescript-friendly type string for codegen
    pub fn type_str(&self) -> &'static str {
        match self {
            RouteAuth::Public => "public",
            RouteAuth::Authenticated => "authenticated",
            RouteAuth::Role(_) => "role",
            RouteAuth::Owner => "owner",
            RouteAuth::OwnerOr(_) => "owner_or",
        }
    }

    /// the role name if this variant has one (for codegen)
    pub fn role_str(&self) -> Option<&'static str> {
        match self {
            RouteAuth::Role(role) | RouteAuth::OwnerOr(role) => Some(role.as_str()),
            _ => None,
        }
    }
}

impl Default for RouteAuth {
    /// any logged-in user: routes must say `Public` explicitly.
    fn default() -> Self {
        RouteAuth::Authenticated
    }
}

/// route metadata. `D` is the app's own domain type (see [`RouteDomain`]);
/// haruspex's own routes use `&'static str`.
#[derive(Debug, Clone)]
pub struct RouteInfo<D = &'static str> {
    pub name: &'static str,
    pub path: &'static str,
    pub method: Method,
    pub domain: D,
    pub request_type: &'static str,
    pub response_type: &'static str,
    /// authorization requirements for this route
    pub auth: RouteAuth,
}
