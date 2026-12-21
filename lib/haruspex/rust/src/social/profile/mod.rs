//! profile disclosure, presence, and contact cards.

pub(super) mod contact;
pub(super) mod contact_profile;
pub(super) mod presence;
pub(super) mod profile;
#[cfg_attr(not(test), allow(dead_code))]
pub(super) mod reachability;

#[cfg(test)]
mod tests;
