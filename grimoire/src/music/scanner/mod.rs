//! music file scanner and discovery module
//! handles filesystem traversal, audio file detection, and import

mod directory;
mod filename_parser;
mod import;
mod models;
pub(crate) mod move_dir;
mod rescan;
mod service;

// re-export public types from models
pub use models::{
    AudioFileInfo, ScanRequest, ScannerConfig, ScannerError, ScannerProgress, ScannerResult,
};

// re-export public service functions
pub use service::{
    import_audio_file, is_supported_audio_file, scan_directory, scan_directory_for_domain,
};

// re-export directory scanning utilities
pub use directory::{
    check_existing_blob_for_path, is_audio_file, scan_directory_and_create_jobs,
    DirectoryScanOutcome, ExistingPathCheck,
};

// re-export import functions
pub use import::{extract_and_import, import_basic, ImportResult};

// re-export rescan-update path
pub use rescan::{update_existing_from_rescan, RescanUpdateResult};

// re-export the move-scan-dir operation
pub use move_dir::{move_scanned_directory, MoveScanDirectoryOptions, MoveScanDirectoryResult};

// re-export filename parser
pub use filename_parser::{parse_filename, ParsedFilename};
