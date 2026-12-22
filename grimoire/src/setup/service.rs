//! setup service - centralizes all setup wizard steps
//!
//! used by both CLI and Tauri to perform the same setup operations.
//! all file operations are non-destructive - existing files are never overwritten.

use serde::Serialize;
use std::path::PathBuf;

use crate::backup::{create_backup, BackupKind, BackupOptions, BackupSummary};
use crate::config::{
    create_config_full, ensure_server_image_blob, get_config, init_config, ConfigError,
    GrimoireConfig, CONFIG_TEMPLATE,
};
use crate::database;
use crate::error::SetupStep;
use crate::users::{CreateInviteCodeRequest, CreateUserRequest, User, UserRole};
use crate::wordlist::{
    initialize_wordlist, ManagementWordlistConfig, WordlistConfig, WordlistService,
};
use crate::GrimoireError;

/// system root username - always created during setup
pub const SYSTEM_ROOT_USERNAME: &str = "freqroot";

/// configuration for setup wizard
#[derive(Debug, Clone)]
pub struct SetupConfig {
    /// canonical data directory path typed by the user when adopting existing data
    pub existing_data_confirmation: Option<String>,
    /// where to write the config file
    pub config_path: PathBuf,
    /// data directory (database, cache, media)
    pub data_dir: PathBuf,
    /// server display name
    pub server_name: String,
    /// server port
    pub server_port: u16,
    /// optional server description (one-line tagline)
    pub description: Option<String>,
    /// optional server icon image path
    pub image_path: Option<String>,
    /// admin username to create (optional - if provided, creates admin user with API key)
    pub admin_username: Option<String>,
    /// generate API key for admin user (requires admin_username)
    pub generate_api_key: bool,
    /// generate invite code (optional, typically for CLI)
    pub generate_invite_code: bool,
    /// whether yt-dlp is available (enables fetch download config)
    pub ytdlp_available: bool,
    /// directory for fetched/uploaded music files (defaults to data_dir/fetch)
    pub fetch_music_dir: Option<PathBuf>,
    /// initial directories to scan with optional tags
    pub initial_scan_dirs: Vec<ScanDir>,
    /// allowed origins for CORS and WebAuthn (None = derive from server_port, vec!["any"] = allow any)
    pub allowed_origins: Option<Vec<String>>,
    /// absolute path to ffmpeg (written to config if provided)
    pub ffmpeg_path: Option<PathBuf>,
    /// absolute path to ffprobe (written to config if provided)
    pub ffprobe_path: Option<PathBuf>,
    /// absolute path to yt-dlp (written to config if provided)
    pub ytdlp_path: Option<PathBuf>,
    /// enable HTTP server (default: true when not provided)
    pub server_enabled: Option<bool>,
    /// enable P2P federation (default: false when not provided)
    pub federation_enabled: Option<bool>,
    /// enable P2P knocking (allow unknown peers to request access, default: false)
    pub knocking_enabled: Option<bool>,
    /// enable remote admin ALPN over federation (default: false)
    pub remote_admin_enabled: Option<bool>,
    /// enable radio subsystem (default: false)
    pub radio_enabled: Option<bool>,
    /// enable server.fetch_music routes (default: false)
    pub fetch_music_enabled: Option<bool>,
    /// enable local unix socket controls (default: false)
    pub control_socket_enabled: bool,
}

/// a directory to scan with optional tags
#[derive(Debug, Clone, Serialize)]
pub struct ScanDir {
    pub path: String,
    pub tags: Vec<String>,
}

/// result of running setup
#[derive(Debug, Clone, Serialize)]
pub struct SetupResult {
    pub success: bool,
    pub config_path: String,
    pub data_dir: String,
    /// system root user (always created)
    pub root_user_id: Option<String>,
    pub root_username: Option<String>,
    /// admin user (created if admin_username provided)
    pub admin_user_id: Option<String>,
    pub admin_username: Option<String>,
    /// API key for admin user
    pub api_key: Option<String>,
    pub invite_code: Option<String>,
    pub scan_jobs_created: usize,
    pub errors: Vec<String>,
    pub error: Option<SetupError>,
    pub backup: Option<BackupSummary>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SetupError {
    pub error_type: String,
    pub detail: String,
    pub details: Option<super::DataDirReport>,
}

impl SetupResult {
    fn fail(&mut self, error: GrimoireError, details: Option<super::DataDirReport>) {
        self.errors.push(error.to_string());
        self.error = Some(SetupError {
            error_type: error.error_type(),
            detail: error.to_string(),
            details,
        });
    }
}

fn setup_backup_config(config: &SetupConfig) -> Result<GrimoireConfig, GrimoireError> {
    let mut backup_config = if config.config_path.try_exists()? {
        let mut existing = crate::config::read_config_from_file(&config.config_path)?;
        existing.loaded_from = Some(config.config_path.clone());
        existing
    } else {
        let mut fresh: GrimoireConfig = toml::from_str(CONFIG_TEMPLATE)
            .map_err(|error| ConfigError::ParseError(error.to_string()))?;
        fresh.data_dir = config.data_dir.clone();
        fresh
    };
    let selected = super::inspect::canonical_data_dir(&config.data_dir)?;
    let actual = super::inspect::canonical_data_dir(&backup_config.data_dir)?;
    if selected != actual {
        return Err(GrimoireError::SetupDataDirMismatch {
            selected: selected.display().to_string(),
            actual: actual.display().to_string(),
        });
    }
    backup_config.data_dir = selected;
    Ok(backup_config)
}

/// setup service handles the complete setup flow
pub struct SetupService;

impl SetupService {
    pub fn new() -> Self {
        Self
    }

    /// run the complete setup process
    ///
    /// this handles: directory setup, config creation, database init,
    /// wordlist init, root user creation, optional API key/invite code
    ///
    /// all operations are non-destructive - existing files are never overwritten
    pub async fn run_setup(&self, config: SetupConfig) -> SetupResult {
        let mut result = SetupResult {
            success: false,
            config_path: config.config_path.display().to_string(),
            data_dir: config.data_dir.display().to_string(),
            root_user_id: None,
            root_username: None,
            admin_user_id: None,
            admin_username: None,
            api_key: None,
            invite_code: None,
            scan_jobs_created: 0,
            errors: Vec::new(),
            error: None,
            backup: None,
        };

        let report = match super::inspect_data_dir(&config.config_path, &config.data_dir).await {
            Ok(report) => report,
            Err(error) => {
                result.fail(error, None);
                return result;
            }
        };
        match crate::storage_migration::pending(&config.config_path) {
            Ok(true) => {
                result.fail(GrimoireError::SetupPendingStorageMove, None);
                return result;
            }
            Err(error) => {
                result.fail(
                    GrimoireError::SetupPendingStorageMoveCheckFailed {
                        message: error.to_string(),
                    },
                    None,
                );
                return result;
            }
            Ok(false) => {}
        }
        if !report.is_empty()
            && report
                .canonical_data_dir
                .to_str()
                .is_none_or(|path| config.existing_data_confirmation.as_deref() != Some(path))
        {
            let error = GrimoireError::ExistingDataFound {
                report: Box::new(report.clone()),
            };
            result.fail(error, Some(report));
            return result;
        }
        if crate::is_config_initialized() {
            let current = get_config();
            let selected_config = super::inspect::canonical_data_dir(&config.config_path);
            let actual_config = current
                .loaded_from
                .as_ref()
                .map(|path| super::inspect::canonical_data_dir(path));
            let (selected_config, actual_config) = match (selected_config, actual_config) {
                (Ok(selected), Some(Ok(actual))) => (selected, actual),
                (Err(error), _) | (_, Some(Err(error))) => {
                    result.fail(error.into(), None);
                    return result;
                }
                (_, None) => {
                    result.fail(
                        GrimoireError::SetupConfigMismatch {
                            selected: config.config_path.display().to_string(),
                            actual: "unknown".to_string(),
                        },
                        None,
                    );
                    return result;
                }
            };
            if selected_config != actual_config {
                result.fail(
                    GrimoireError::SetupConfigMismatch {
                        selected: config.config_path.display().to_string(),
                        actual: current.loaded_from.map_or_else(
                            || "unknown".to_string(),
                            |path| path.display().to_string(),
                        ),
                    },
                    None,
                );
                return result;
            }
            match super::inspect::canonical_data_dir(&current.data_dir) {
                Ok(actual) if actual == report.canonical_data_dir => {}
                Ok(actual) => {
                    result.fail(
                        GrimoireError::SetupDataDirMismatch {
                            selected: report.canonical_data_dir.display().to_string(),
                            actual: actual.display().to_string(),
                        },
                        None,
                    );
                    return result;
                }
                Err(error) => {
                    result.fail(error.into(), None);
                    return result;
                }
            }
        }
        if !report.is_empty() {
            let backup_config = match setup_backup_config(&config) {
                Ok(config) => config,
                Err(error) => {
                    result.fail(error, None);
                    return result;
                }
            };
            match create_backup(
                &backup_config,
                BackupOptions {
                    kind: BackupKind::PreSetup,
                    include_blob_data: false,
                },
            )
            .await
            {
                Ok(backup) => result.backup = Some(backup),
                Err(error) => {
                    result.fail(error, None);
                    return result;
                }
            }
        }

        // step 1: ensure directories exist (non-destructive)
        if let Err(e) = self.ensure_directories(&config) {
            result
                .errors
                .push(format!("failed to create directories: {}", e));
            return result;
        }

        // step 2: create config file if it doesn't exist
        if let Err(e) = self.create_config_file_if_missing(&config) {
            result
                .errors
                .push(format!("failed to create config: {}", e));
            return result;
        }

        // step 3: initialize config and database
        if let Err(e) = self.initialize_database(&config).await {
            result
                .errors
                .push(format!("failed to initialize database: {}", e));
            return result;
        }

        // step 4: initialize wordlist (non-fatal if fails)
        if let Err(e) = self.initialize_wordlist() {
            result
                .errors
                .push(format!("wordlist initialization failed (non-fatal): {}", e));
        }

        // step 4b: create server image blob if image_path is configured (non-fatal)
        if let Err(e) = self.ensure_server_image_blob(&config).await {
            result.errors.push(format!(
                "server image blob creation failed (non-fatal): {}",
                e
            ));
        }

        // step 5: create system root user (always created)
        let root_user = match self.create_system_root_user().await {
            Ok(user) => {
                result.root_user_id = Some(user.id.clone());
                result.root_username = Some(user.username.clone());
                user
            }
            Err(e) => {
                result
                    .errors
                    .push(format!("failed to create system root user: {}", e));
                return result;
            }
        };

        // step 6: optionally create admin user (if admin_username provided)
        if let Some(admin_username) = &config.admin_username {
            match self.create_admin_user(admin_username).await {
                Ok(admin_user) => {
                    result.admin_user_id = Some(admin_user.id.clone());
                    result.admin_username = Some(admin_user.username.clone());

                    // step 6b: optionally generate API key for admin user
                    if config.generate_api_key {
                        match self.generate_api_key(&admin_user.id).await {
                            Ok(key) => result.api_key = Some(key),
                            Err(e) => result
                                .errors
                                .push(format!("failed to generate API key: {}", e)),
                        }
                    }
                }
                Err(e) => {
                    result
                        .errors
                        .push(format!("failed to create admin user: {}", e));
                    return result;
                }
            }
        }

        // step 7: optionally generate invite code (using root user)
        if config.generate_invite_code {
            match self.generate_invite_code(&root_user).await {
                Ok(code) => result.invite_code = Some(code),
                Err(e) => result
                    .errors
                    .push(format!("failed to generate invite code: {}", e)),
            }
        }

        // step 8: queue initial scan jobs
        if !config.initial_scan_dirs.is_empty() {
            match self.queue_initial_scans(&config).await {
                Ok(count) => result.scan_jobs_created = count,
                Err(e) => {
                    result
                        .errors
                        .push(format!("failed to queue scan jobs (non-fatal): {}", e));
                }
            }
        }

        result.success = true;
        result
    }

    /// step 1: ensure directories exist (non-destructive)
    ///
    /// only creates directories if they don't exist, never removes or overwrites
    fn ensure_directories(&self, config: &SetupConfig) -> Result<(), GrimoireError> {
        // create data directory if it doesn't exist
        if !config.data_dir.exists() {
            std::fs::create_dir_all(&config.data_dir)?;
        }

        // create fetch subdirectory for music downloads
        let fetch_dir = config
            .fetch_music_dir
            .clone()
            .unwrap_or_else(|| config.data_dir.join("fetch"));
        if !fetch_dir.exists() {
            std::fs::create_dir_all(&fetch_dir)?;
        }

        Ok(())
    }

    /// step 2: create config file if it doesn't exist
    ///
    /// never overwrites an existing config file
    fn create_config_file_if_missing(&self, config: &SetupConfig) -> Result<PathBuf, ConfigError> {
        if config.config_path.exists() {
            // config already exists - don't overwrite
            return Ok(config.config_path.clone());
        }

        // convert empty image_path to None
        let image_path = config.image_path.clone().filter(|s| !s.is_empty());

        // use custom fetch_music_dir or default to data_dir/fetch
        let fetch_music_dir = config
            .fetch_music_dir
            .clone()
            .unwrap_or_else(|| config.data_dir.join("fetch"));

        let path = create_config_full(
            Some(config.config_path.clone()),
            Some(config.data_dir.clone()),
            false, // don't auto-run migrations, we do it explicitly
            Some(config.server_name.clone()),
            Some(config.server_port),
            config.description.clone(),
            image_path,
            config.ytdlp_available,
            Some(fetch_music_dir),
            config.allowed_origins.clone(),
            config.ffmpeg_path.clone(),
            config.ffprobe_path.clone(),
            config.ytdlp_path.clone(),
            config.server_enabled,
            config.federation_enabled,
            config.knocking_enabled,
            config.remote_admin_enabled,
            config.radio_enabled,
            config.fetch_music_enabled,
        )?;
        if config.control_socket_enabled {
            crate::config::set_control_socket_enabled(&path, true)?;
        }
        Ok(path)
    }

    /// step 3: initialize config and database
    ///
    /// creates wordlist and database files only if they don't exist
    async fn initialize_database(&self, config: &SetupConfig) -> Result<(), GrimoireError> {
        // initialize config if not already done
        if !crate::is_config_initialized() {
            init_config(Some(config.config_path.clone()))?;
        }

        let grimoire_config = get_config();

        // create wordlist file if it doesn't exist
        let wordlist_path = grimoire_config.wordlist_path();
        if !wordlist_path.exists() {
            let content = self.generate_default_wordlist_content()?;
            std::fs::write(&wordlist_path, content)?;
        }

        // create database file if it doesn't exist
        let db_path = grimoire_config.database_path();
        if !db_path.exists() {
            std::fs::File::create(&db_path)?;
        }

        // initialize database connection
        database::initialize().await?;

        // explicitly run migrations
        database::run_migrations().await?;

        Ok(())
    }

    /// generate default wordlist content
    fn generate_default_wordlist_content(&self) -> Result<String, GrimoireError> {
        let service = WordlistService::new();
        let wordlist_config = WordlistConfig::default();
        match service.generate_wordlist(&wordlist_config) {
            Ok(result) => Ok(result.words.join("\n") + "\n"),
            Err(e) => Err(GrimoireError::SetupFailed {
                step: SetupStep::Wordlist,
                message: format!("failed to generate wordlist: {}", e),
            }),
        }
    }

    /// step 4: initialize wordlist
    fn initialize_wordlist(&self) -> Result<(), GrimoireError> {
        let wordlist_config = ManagementWordlistConfig::default();
        let result = initialize_wordlist(&wordlist_config);
        if result.is_success() {
            Ok(())
        } else {
            Err(GrimoireError::SetupFailed {
                step: SetupStep::Wordlist,
                message: "wordlist initialization failed".to_string(),
            })
        }
    }

    /// step 4b: create server image blob if image_path is configured
    ///
    /// reads the server image from the configured path, creates a media blob,
    /// and updates the config file with the blob_id for P2P transport
    async fn ensure_server_image_blob(&self, config: &SetupConfig) -> Result<(), GrimoireError> {
        // check if image_path is configured
        let grimoire_config = get_config();
        if grimoire_config
            .server
            .as_ref()
            .and_then(|s| s.image_path.as_ref())
            .is_none()
        {
            // no image configured, skip
            return Ok(());
        }

        // create the blob and update config
        ensure_server_image_blob(&config.config_path)
            .await
            .map_err(|e| GrimoireError::SetupFailed {
                step: SetupStep::Config,
                message: format!("failed to create server image blob: {}", e),
            })?;

        Ok(())
    }

    /// step 5: create system root user (hardcoded username)
    async fn create_system_root_user(&self) -> Result<User, GrimoireError> {
        // use bootstrap method which bypasses the permission check
        let response = crate::users::provision::bootstrap_root_user(SYSTEM_ROOT_USERNAME).await;

        match response.data {
            Some(user) => Ok(user),
            None => {
                let error = response
                    .errors
                    .first()
                    .map(|e| e.detail.clone())
                    .unwrap_or_else(|| "unknown error".to_string());
                Err(GrimoireError::SetupFailed {
                    step: SetupStep::User,
                    message: error,
                })
            }
        }
    }

    /// step 6: create admin user with provided username
    async fn create_admin_user(&self, username: &str) -> Result<User, GrimoireError> {
        let request = CreateUserRequest {
            username: username.to_string(),
            role: Some(UserRole::Admin),
            invite_code: None,
        };

        let response = crate::users::provision::register_user(&request).await;

        match response.data {
            Some(user) => Ok(user),
            None => {
                let error = response
                    .errors
                    .first()
                    .map(|e| e.detail.clone())
                    .unwrap_or_else(|| "unknown error".to_string());
                Err(GrimoireError::SetupFailed {
                    step: SetupStep::User,
                    message: error,
                })
            }
        }
    }

    /// step 6: generate API key for user
    async fn generate_api_key(&self, user_id: &str) -> Result<String, GrimoireError> {
        let response = crate::users::api_keys::generate_api_key(user_id).await;

        match response.data.and_then(|u| u.api_key) {
            Some(key) => Ok(key),
            None => Err(GrimoireError::SetupFailed {
                step: SetupStep::ApiKey,
                message: "failed to generate API key".to_string(),
            }),
        }
    }

    /// step 7: generate invite code (grants admin role for CLI setup)
    async fn generate_invite_code(&self, user: &User) -> Result<String, GrimoireError> {
        let request = CreateInviteCodeRequest {
            link_for_user_id: None,
            expires_hours: None,
            grants_role: Some(UserRole::Admin), // CLI setup generates admin invites
            max_uses: None,
        };

        let response = crate::users::provision::generate_invite_codes(&request, 1, 3, user).await;

        match response.data.and_then(|codes| codes.into_iter().next()) {
            Some(code) => Ok(code.code),
            None => Err(GrimoireError::SetupFailed {
                step: SetupStep::InviteCode,
                message: "failed to generate invite code".to_string(),
            }),
        }
    }

    /// step 8: queue initial scan jobs for directories
    async fn queue_initial_scans(&self, config: &SetupConfig) -> Result<usize, GrimoireError> {
        use crate::jobs::add_directory_tags;
        use crate::music::scanner::scan_directory;

        let session_id = format!("setup-{}", time::OffsetDateTime::now_utc().unix_timestamp());
        let mut total_jobs = 0;

        for scan_dir in &config.initial_scan_dirs {
            // check directory exists before trying to scan
            let path = std::path::Path::new(&scan_dir.path);
            if !path.exists() {
                continue;
            }

            // set up directory tag rules if tags were specified
            if !scan_dir.tags.is_empty() {
                let _ = add_directory_tags(
                    &scan_dir.path,
                    scan_dir.tags.clone(),
                    Some("setup".to_string()),
                )
                .await;
            }

            // scan_directory creates import jobs for audio files found
            let response = scan_directory(
                &scan_dir.path,
                &session_id,
                true, // recursive
                None, // no max depth
                None, // default extensions
                true, // skip tracked subdirs for teh perf
            )
            .await;

            if let Some(outcome) = response.data {
                total_jobs += outcome.jobs_created;
            }
        }

        Ok(total_jobs)
    }
}

impl Default for SetupService {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::{Connection, SqliteConnection};
    use std::collections::BTreeMap;
    use std::path::Path;

    fn setup_config(root: &Path) -> SetupConfig {
        SetupConfig {
            existing_data_confirmation: None,
            config_path: root.join("freqhole-config.toml"),
            data_dir: root.join("data"),
            server_name: "test".into(),
            server_port: 8081,
            description: None,
            image_path: None,
            admin_username: None,
            generate_api_key: false,
            generate_invite_code: false,
            ytdlp_available: false,
            fetch_music_dir: None,
            initial_scan_dirs: vec![],
            allowed_origins: None,
            ffmpeg_path: None,
            ffprobe_path: None,
            ytdlp_path: None,
            server_enabled: None,
            federation_enabled: None,
            knocking_enabled: None,
            remote_admin_enabled: None,
            radio_enabled: None,
            fetch_music_enabled: None,
            control_socket_enabled: false,
        }
    }

    fn file_hashes(root: &Path) -> BTreeMap<PathBuf, blake3::Hash> {
        walkdir::WalkDir::new(root)
            .into_iter()
            .map(Result::unwrap)
            .filter(|entry| entry.file_type().is_file())
            .map(|entry| {
                let path = entry.path().strip_prefix(root).unwrap().to_path_buf();
                (path, blake3::hash(&std::fs::read(entry.path()).unwrap()))
            })
            .collect()
    }

    async fn old_database(path: &Path) {
        let options = sqlx::sqlite::SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(true);
        let mut db = SqliteConnection::connect_with(&options).await.unwrap();
        for statement in [
            "CREATE TABLE user_accountz (id TEXT)",
            "INSERT INTO user_accountz VALUES ('one'), ('two')",
            "CREATE TABLE songz (id TEXT)",
            "INSERT INTO songz VALUES ('one'), ('two'), ('three')",
            "CREATE TABLE _sqlx_migrations (version INTEGER, success INTEGER)",
            "INSERT INTO _sqlx_migrations VALUES (5, 1)",
        ] {
            sqlx::query(statement).execute(&mut db).await.unwrap();
        }
        db.close().await.unwrap();
    }

    #[test]
    fn new_config_persists_control_socket_choice_and_preserves_existing_config() {
        for enabled in [false, true] {
            let directory = tempfile::tempdir().unwrap();
            let mut config = setup_config(directory.path());
            config.control_socket_enabled = enabled;
            let service = SetupService::new();
            service.create_config_file_if_missing(&config).unwrap();
            let text = std::fs::read_to_string(&config.config_path).unwrap();
            let parsed: toml::Value = toml::from_str(&text).unwrap();
            assert_eq!(parsed["control_socket"]["enabled"].as_bool(), Some(enabled));
            let mut opposite = config;
            opposite.control_socket_enabled = !enabled;
            service.create_config_file_if_missing(&opposite).unwrap();
            assert_eq!(
                std::fs::read_to_string(&opposite.config_path).unwrap(),
                text
            );
        }
    }

    #[tokio::test]
    async fn inspection_and_unconfirmed_setup_never_change_existing_files() {
        for existing in ["grimoire.db", "iroh-identity.key", "haruspex.db"] {
            let directory = tempfile::tempdir().unwrap();
            let mut config = setup_config(directory.path());
            std::fs::create_dir(&config.data_dir).unwrap();
            let path = config.data_dir.join(existing);
            if existing == "grimoire.db" {
                old_database(&path).await;
            } else {
                std::fs::write(&path, b"existing data").unwrap();
            }
            let before = file_hashes(directory.path());
            let report = super::super::inspect_data_dir(&config.config_path, &config.data_dir)
                .await
                .unwrap();
            assert!(!report.is_empty());
            if let Some(db) = &report.grimoire_db {
                assert_eq!(
                    (db.users, db.songs, db.highest_migration),
                    (Some(2), Some(3), Some(5))
                );
            }
            assert_eq!(file_hashes(directory.path()), before);
            for confirmation in [None, Some("wrong path".to_string())] {
                config.existing_data_confirmation = confirmation;
                let result = SetupService::new().run_setup(config.clone()).await;
                assert_eq!(
                    result.error.as_ref().unwrap().error_type,
                    "existing_data_found"
                );
                assert!(result.error.unwrap().details.is_some());
                assert_eq!(file_hashes(directory.path()), before);
            }
        }
    }

    #[tokio::test]
    async fn wal_counts_are_unavailable_without_changing_files() {
        let directory = tempfile::tempdir().unwrap();
        let config = setup_config(directory.path());
        std::fs::create_dir(&config.data_dir).unwrap();
        old_database(&config.data_dir.join("grimoire.db")).await;
        std::fs::write(config.data_dir.join("grimoire.db-wal"), b"uncheckpointed").unwrap();
        let before = file_hashes(directory.path());
        let report = super::super::inspect_data_dir(&config.config_path, &config.data_dir)
            .await
            .unwrap();
        let db = report.grimoire_db.unwrap();
        assert!(db.counts_unavailable);
        assert_eq!(
            (db.users, db.songs, db.highest_migration),
            (None, None, None)
        );
        assert_eq!(file_hashes(directory.path()), before);
    }

    #[tokio::test]
    async fn pending_storage_move_stops_setup_without_changes() {
        let directory = tempfile::tempdir().unwrap();
        let mut config = setup_config(directory.path());
        std::fs::create_dir(&config.data_dir).unwrap();
        SetupService::new()
            .create_config_file_if_missing(&config)
            .unwrap();
        std::fs::write(
            config.config_path.with_extension("toml.storage-move.json"),
            b"pending move",
        )
        .unwrap();
        config.existing_data_confirmation = Some(
            std::fs::canonicalize(&config.data_dir)
                .unwrap()
                .to_str()
                .unwrap()
                .to_string(),
        );
        let before = file_hashes(directory.path());
        let result = SetupService::new().run_setup(config).await;
        assert_eq!(
            result.error.unwrap().error_type,
            "setup_pending_storage_move"
        );
        assert!(result.backup.is_none());
        assert_eq!(file_hashes(directory.path()), before);
    }

    #[tokio::test]
    async fn setup_backup_without_config_preserves_key() {
        for name in ["iroh-identity.key", "grimoire.db", "haruspex.db"] {
            let directory = tempfile::tempdir().unwrap();
            let config = setup_config(directory.path());
            std::fs::create_dir(&config.data_dir).unwrap();
            if name.ends_with(".db") {
                old_database(&config.data_dir.join(name)).await;
            } else {
                std::fs::write(config.data_dir.join(name), b"key").unwrap();
            }
            assert!(!config.config_path.exists());
            let backup_config = setup_backup_config(&config).unwrap();
            let backup = create_backup(
                &backup_config,
                BackupOptions {
                    kind: BackupKind::PreSetup,
                    include_blob_data: false,
                },
            )
            .await
            .unwrap();
            assert!(backup.directory.join(name).is_file());
            if name == "iroh-identity.key" {
                assert_eq!(std::fs::read(backup.directory.join(name)).unwrap(), b"key");
            }
            assert!(!config.config_path.exists());
            assert_eq!(
                backup_config.backup_dir(),
                std::fs::canonicalize(&config.data_dir)
                    .unwrap()
                    .join("backups")
            );
        }
    }

    #[test]
    fn fresh_and_confirmed_setup_run_in_isolation() {
        for case in [
            "fresh",
            "iroh-identity.key",
            "grimoire.db",
            "haruspex.db",
            "freqhole-blobz",
        ] {
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--ignored",
                    "--exact",
                    "setup::service::tests::isolated_setup_cases",
                    "--nocapture",
                ])
                .env("SETUP_TEST_CASE", case)
                .status()
                .unwrap();
            assert!(status.success(), "{case}");
        }
    }

    #[tokio::test]
    #[ignore = "run in an isolated process by fresh_and_confirmed_setup_run_in_isolation"]
    async fn isolated_setup_cases() {
        let directory = tempfile::tempdir().unwrap();
        let mut config = setup_config(directory.path());
        let case = std::env::var("SETUP_TEST_CASE").unwrap();
        if case != "fresh" {
            std::fs::create_dir(&config.data_dir).unwrap();
            let path = config.data_dir.join(&case);
            if case == "freqhole-blobz" {
                std::fs::create_dir(&path).unwrap();
                std::fs::write(path.join("marker"), b"existing blob").unwrap();
            } else if case.ends_with(".db") {
                let options = sqlx::sqlite::SqliteConnectOptions::new()
                    .filename(&path)
                    .create_if_missing(true);
                let mut db = SqliteConnection::connect_with(&options).await.unwrap();
                sqlx::query("CREATE TABLE existing_marker (id INTEGER)")
                    .execute(&mut db)
                    .await
                    .unwrap();
                db.close().await.unwrap();
            } else {
                std::fs::write(&path, b"existing key").unwrap();
            }
            config.existing_data_confirmation = Some(
                std::fs::canonicalize(&config.data_dir)
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .to_string(),
            );
            let adopted = SetupService::new().run_setup(config.clone()).await;
            let backup = adopted
                .backup
                .as_ref()
                .expect("backup is taken before setup");
            if case == "freqhole-blobz" {
                assert!(backup.manifest.entries.is_empty());
                assert_eq!(
                    std::fs::read(path.join("marker")).unwrap(),
                    b"existing blob"
                );
            } else {
                assert!(backup.directory.join(&case).is_file());
            }
            assert!(config.config_path.is_file(), "{:?}", adopted.errors);
            assert!(adopted.success, "{:?}", adopted.errors);
            return;
        }
        let report = super::super::inspect_data_dir(&config.config_path, &config.data_dir)
            .await
            .unwrap();
        assert!(report.is_empty());
        let first = SetupService::new().run_setup(config.clone()).await;
        assert!(first.success, "{:?}", first.errors);
        assert!(first.backup.is_none());

        config.existing_data_confirmation = Some(
            std::fs::canonicalize(&config.data_dir)
                .unwrap()
                .to_str()
                .unwrap()
                .to_string(),
        );
        let adopted = SetupService::new().run_setup(config).await;
        let backup = adopted
            .backup
            .as_ref()
            .expect("backup is taken before setup");
        assert!(backup.directory.join("grimoire.db").is_file());
        assert!(backup.directory.join("manifest.json").is_file());
        assert!(adopted.success, "{:?}", adopted.errors);
    }
}
