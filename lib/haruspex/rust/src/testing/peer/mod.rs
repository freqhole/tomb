//! deterministic peer scenarios and in-process port implementations for tests.
//! depends on the ports, not a peer core; omit `test-utils` to leave it out of a build.

mod adapter;
mod cast;
mod clock;
mod format;
mod loopback;
mod runner;

#[cfg(test)]
mod tests;

pub use adapter::{
    FriendPresence, FriendStatus, FriendView, IncomingRequest, OutgoingRequest, ProbeView,
    RequestView, ScenarioPeer, ScenarioView,
};
pub use cast::{cast_by_key, cast_key, cast_member, cast_signer, CastMember, CastName, SeqIds};
pub use clock::ManualClock;
pub use format::{
    parse_duration, parse_scenario, Advance, Alters, Fields, Holds, PeerSetup, Scenario,
    ScenarioReachability, ScenarioStep, Sends, Settle,
};
pub use loopback::LoopbackNetwork;
pub use runner::{
    run_scenario, ScenarioEnv, ScenarioError, ScenarioReport, ScenarioStepResult, ScenarioStepper,
};
