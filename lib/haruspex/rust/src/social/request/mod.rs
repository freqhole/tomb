//! friend requests: accept rules, deadlines, rate limits, local decisions, and wire bodies.

pub(super) mod accept;
pub(super) mod deadline;
pub(super) mod decide_local;
pub(super) mod origin;
pub(super) mod rate;
pub(super) mod tickets;
pub(super) mod wire;

#[cfg(test)]
pub(super) mod tests;
