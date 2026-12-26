//! the poc's scenarios and the recorded transcripts in `fixtures/seal`, and the manager's shared
//! scenarios (which also run in `seal-wasm`, where the `seal` feature is off).

mod manager;
#[cfg(feature = "seal")]
mod scenarios;
#[cfg(feature = "seal")]
mod transcript;
