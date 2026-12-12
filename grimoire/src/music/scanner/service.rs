//! Music scanner service - public API
//!
//! Provides high-level functions for scanning directories and importing audio files.
//! This module delegates to specialized submodules for implementation details.

use crate::error::ErrorDetail;
use crate::GrimoireResponse;
use std::path::Path;

pub use super::directory::{is_audio_file, scan_directory_and_create_jobs, DirectoryScanOutcome};
pub use super::import::{extract_and_import, ImportResult};

/// Scan a directory for audio files and create import jobs
///
/// This is the main entry point for directory scanning. It will:
/// - Traverse the directory tree (respecting max_depth if provided)
/// - Filter for audio files by extension
/// - Create a processing job for each audio file found
///
/// # Arguments
///
/// * `path` - Directory path to scan
/// * `session_id` - Job session ID to associate jobs with
/// * `recursive` - Whether to scan subdirectories
/// * `max_depth` - Maximum depth for recursive scanning (None = unlimited)
/// * `file_extensions` - Custom audio extensions (None = use defaults)
/// * `skip_tracked_subdirs` - Skip subdirectories already in scanned_directories table
///
/// # Returns
///
/// A breakdown of files discovered vs. queued/skipped and jobs created - see
/// `DirectoryScanOutcome`. a directory can discover files and still create
/// zero jobs if every file is already imported and unchanged.
pub async fn scan_directory(
    path: &str,
    session_id: &str,
    recursive: bool,
    max_depth: Option<u32>,
    file_extensions: Option<Vec<String>>,
    skip_tracked_subdirs: bool,
) -> GrimoireResponse<DirectoryScanOutcome> {
    match scan_directory_and_create_jobs(
        path,
        session_id,
        recursive,
        max_depth,
        file_extensions,
        skip_tracked_subdirs,
    )
    .await
    {
        Ok(outcome) => GrimoireResponse::success(
            format!(
                "scanned directory: {} file(s) found, {} queued for import, {} unchanged or intentionally deleted, {} job(s) created",
                outcome.file_count, outcome.files_queued, outcome.files_skipped, outcome.jobs_created
            ),
            outcome,
        ),
        Err(e) => {
            GrimoireResponse::failure(format!("Failed to scan directory: {}", e), vec![e.into()])
        }
    }
}

/// scan the selected media pipelines within one job session.
pub async fn scan_directory_for_domain(
    path: &str,
    session_id: &str,
    recursive: bool,
    domain: crate::external_storage::sources::SourceDomain,
) -> GrimoireResponse<DirectoryScanOutcome> {
    use crate::external_storage::sources::SourceDomain;
    match domain {
        SourceDomain::Music => scan_directory(path, session_id, recursive, None, None, false).await,
        SourceDomain::Video => {
            crate::video::scan_directory(path, session_id, recursive, None, None, false).await
        }
        SourceDomain::Both => {
            let music = scan_directory(path, session_id, recursive, None, None, false).await;
            let video =
                crate::video::scan_directory(path, session_id, recursive, None, None, false).await;
            match (music.data, video.data) {
                (Some(m), Some(v)) if music.success && video.success => {
                    let merged = DirectoryScanOutcome {
                        file_count: m.file_count + v.file_count,
                        files_queued: m.files_queued + v.files_queued,
                        files_skipped: m.files_skipped + v.files_skipped,
                        jobs_created: m.jobs_created + v.jobs_created,
                    };
                    GrimoireResponse::success(
                        format!(
                            "scanned directory: {} file(s) found, {} queued for import, {} unchanged or intentionally deleted, {} job(s) created",
                            merged.file_count, merged.files_queued, merged.files_skipped, merged.jobs_created
                        ),
                        merged,
                    )
                }
                _ => GrimoireResponse::failure(
                    format!(
                        "both-domain scan partially failed: music={}, video={}",
                        music.message, video.message
                    ),
                    music.errors.into_iter().chain(video.errors).collect(),
                ),
            }
        }
    }
}

/// Import a single audio file into the music library
///
/// Attempts to extract metadata from the file and create a complete
/// song record with artist/album relationships. Falls back to basic
/// import if metadata extraction fails.
///
/// # Arguments
///
/// * `media_blob_id` - ID of the media blob for this file
/// * `file_path` - Path to the audio file
/// * `created_by` - Optional user ID that created/uploaded this file
///
/// # Returns
///
/// ImportResult containing song/artist/album IDs and extraction status
pub async fn import_audio_file(
    media_blob_id: &str,
    file_path: &Path,
    created_by: Option<String>,
) -> GrimoireResponse<ImportResult> {
    match extract_and_import(media_blob_id, file_path, created_by, None).await {
        Ok(result) => GrimoireResponse::success("Audio file imported successfully", result),
        Err(e) => {
            // check if this is a JobError with a wrapped GrimoireResponse
            let error_str = format!("{}", e);
            if error_str.contains("Duplicate song detected") || error_str.contains("duplicate_song")
            {
                // preserve the duplicate error for early bail-out detection
                GrimoireResponse::failure(
                    "Failed to import audio file",
                    vec![ErrorDetail::new(
                        "duplicate_song",
                        "Duplicate Song",
                        format!("job processing failed: {}", e),
                    )],
                )
            } else {
                GrimoireResponse::failure(
                    "Failed to import audio file",
                    vec![ErrorDetail::new(
                        "import_failed",
                        "Import Failed",
                        format!("Failed to import audio file: {}", e),
                    )],
                )
            }
        }
    }
}

/// Check if a file is a supported audio format
///
/// # Arguments
///
/// * `path` - Path to check
///
/// # Returns
///
/// true if the file has a supported audio extension
pub fn is_supported_audio_file(path: &Path) -> bool {
    use crate::config::get_config;
    let extensions = get_config().media.supported_audio_formats.clone();
    is_audio_file(path, &extensions)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn test_is_supported_audio_file() {
        crate::config::init_config_for_tests();
        let mp3 = PathBuf::from("test.mp3");
        assert!(is_supported_audio_file(&mp3));

        let txt = PathBuf::from("test.txt");
        assert!(!is_supported_audio_file(&txt));
    }
}
