//! the single wasm build of haruspex's sealed threads: the `seal` module of the haruspex crate,
//! compiled by path, and its browser binding in `wasm`.

#[path = "../../rust/src/seal/mod.rs"]
pub mod seal;

#[cfg(target_arch = "wasm32")]
mod wasm;
