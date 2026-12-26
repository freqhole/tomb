//! setup wizard shared logic
//!
//! provides dependency checks, defaults, and a setup service for CLI and Tauri.
//! the UI/prompting is handled by each frontend, but the core logic lives here.

mod checks;
mod defaults;
mod embedded_assets;
mod inspect;
mod service;

pub use checks::{check_dependencies, smoke_test_ffmpeg, DependencyStatus};
pub use defaults::{default_server_name, get_defaults, get_local_defaults, SetupDefaults};
pub use embedded_assets::{
    extract_spume_to, has_embedded_spume, update_spume_to, ExtractResult, UpdateSpumeError,
    UpdateSpumeResult, SPUME_DIST,
};
pub use inspect::{inspect_data_dir, inspect_root_user, DataDirReport, DatabaseReport};
pub use service::{
    ScanDir, SetupConfig, SetupError, SetupResult, SetupService, SYSTEM_ROOT_USERNAME,
};
