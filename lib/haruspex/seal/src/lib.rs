//! proof of concept crate. the whole implementation is the `seal` module in `src/seal/`, which
//! moves into the haruspex crate unchanged; `wasm` is the browser binding, kept outside of it.

pub mod seal;

#[cfg(target_arch = "wasm32")]
mod wasm;
