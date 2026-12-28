//! source-scanning architecture rules for the haruspex crate. each rule family is one
//! module: add a rule by adding a file and a `mod` line, remove it by deleting both.
//! rule modules may use `scan` but never each other.

mod adapters;
mod directories;
mod plaintext;
mod scan;
mod sqlx;
mod surface;
mod zod;
