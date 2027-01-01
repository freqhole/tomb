//! response types for grimoire's public api.
//!
//! every public function returns `GrimoireResponse<T>`: haruspex's
//! `ApiResponse`, the one envelope every freqhole api shares.

pub use haruspex::api::{ApiResponse as GrimoireResponse, Respond};
