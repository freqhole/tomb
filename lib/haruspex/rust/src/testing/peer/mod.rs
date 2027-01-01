//! deterministic peer scenarios and in-process port implementations for tests.
//! the runner depends on the ports; the world assembles actual cores for shared scenarios.
//! omit `test-utils` to leave the harness out of a production build.

mod adapter;
mod cast;
mod clock;
mod format;
mod loopback;
#[cfg(feature = "iroh")]
pub mod persona;
mod runner;
mod world;

#[cfg(test)]
mod tests;

#[cfg(feature = "iroh")]
pub use crate::testing::world::persona::{
    CastPersona, CastPersonaAnswer, CastPersonaAppUse, CastPersonaChat, CastPersonaChatBehavior,
    CastPersonaCommandScope, CastPersonaCommands, CastPersonaDecision, CastPersonaFriendRequest,
    CastPersonaPresence, CastPersonaPresenceBehavior, CastPersonaTrigger, CastPersonaTriggerMatch,
};
pub use adapter::{
    FriendPresence, FriendStatus, FriendView, IncomingRequest, OutgoingRequest, ProbeView,
    RequestView, ScenarioPeer, ScenarioView,
};
pub use cast::{cast_by_key, cast_key, cast_member, cast_signer, CastMember, CastName, SeqIds};
pub use clock::ManualClock;
pub use format::{
    expand_scenario, parse_duration, parse_scenario, vary_scenario, Advance, Alters, Fields,
    PeerSetup, Scenario, ScenarioReachability, ScenarioStep, Sends, Settle, SyncSetup, Variation,
    VARIATIONS,
};
pub use loopback::LoopbackNetwork;
#[cfg(feature = "iroh")]
pub use persona::{
    host_access_command, load_persona, start_persona, ActionFuture, AppAction, DirectorFuture,
    HostAction, HostControls, PersonaCastMember, PersonaCommandHandle, PersonaDirector,
    PersonaEngine, PersonaOptions, PersonaRoster,
};
pub use runner::{
    run_scenario, ScenarioEnv, ScenarioError, ScenarioReport, ScenarioStepResult, ScenarioStepper,
};
#[cfg(feature = "seal")]
pub use world::build_sealed_peer_world;
pub use world::{build_peer_world, CoreScenarioPeer};

/// opens a seeded memory bootstrap on a test transport instead of iroh.
#[cfg(feature = "iroh")]
pub async fn open_bootstrap_with_transport(
    mut options: crate::peer::bootstrap::BootstrapOptions,
    transport: std::sync::Arc<dyn crate::peer::Transport>,
) -> Result<crate::peer::bootstrap::Bootstrap, crate::peer::bootstrap::BootstrapError> {
    if options.seed.is_none() {
        return Err(crate::peer::bootstrap::BootstrapError::failed(
            "a test transport requires a cast seed",
        ));
    }
    options.test_transport = Some(transport);
    crate::peer::bootstrap::open_bootstrap(options).await
}
