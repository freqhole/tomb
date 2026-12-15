//! freqhole CLI library
//!
//! the binary at `cli/src/main.rs` is a thin wrapper around `run()`.
//! exposing the entrypoint as a library lets other binaries (notably
//! the tauri desktop app) reuse the full cli surface — when launched
//! with arguments — without having to ship a second executable.

pub mod commands;
pub mod plumbing;

use anyhow::Result;
use clap::{Parser, Subcommand};
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

#[derive(Parser)]
#[command(name = "rathole")]
#[command(about = "freqhole music server CLI", long_about = None)]
pub struct Cli {
    /// Optional path to config file
    #[arg(long, global = true)]
    pub config: Option<std::path::PathBuf>,

    /// Output as JSON
    #[arg(long, global = true)]
    pub json_output: bool,

    /// shorthand for `rathole --player` with no other subcommand given -
    /// lets `rathole --player` work directly instead of requiring the
    /// (confusingly doubled, since the binary itself is also named
    /// `rathole`) `rathole rathole --player`.
    #[arg(long)]
    pub player: bool,

    #[command(subcommand)]
    pub command: Option<Commands>,
}

#[derive(Subcommand)]
#[allow(clippy::large_enum_variant)]
pub enum Commands {
    /// Initial setup (config, database, wordlist)
    Setup(commands::setup::SetupArgs),

    /// Configuration management
    Config {
        #[command(subcommand)]
        action: plumbing::ConfigAction,
    },

    /// Job queue management
    Jobs {
        #[command(subcommand)]
        action: plumbing::JobAction,
    },

    /// Database operations
    Database {
        #[command(subcommand)]
        action: plumbing::DatabaseAction,
    },

    /// Music query operations
    Music {
        #[command(subcommand)]
        action: plumbing::MusicAction,
    },

    /// Video query operations
    Video {
        #[command(subcommand)]
        action: plumbing::VideoAction,
    },

    /// Wordlist operations
    Wordlist {
        #[command(subcommand)]
        action: plumbing::WordlistAction,
    },

    /// User management operations
    Users {
        #[command(subcommand)]
        action: plumbing::UserAction,
    },

    /// Maintenance operations
    Maintenance {
        #[command(subcommand)]
        action: plumbing::MaintenanceAction,
    },

    /// Analytics operations
    Analytics {
        #[command(subcommand)]
        action: plumbing::AnalyticsAction,
    },

    /// Directory tag rules (auto-tag albums based on file location)
    DirTags {
        #[command(subcommand)]
        action: plumbing::DirTagsAction,
    },

    /// Federation (P2P) operations - sync users from haruspex
    Federation {
        #[command(subcommand)]
        action: plumbing::FederationAction,
    },

    /// Blob operations (blake3 hashes for P2P streaming)
    Blobz {
        #[command(subcommand)]
        action: plumbing::BlobzAction,
    },

    /// one-shot migration of media_blobz + blob_data into reliquary's blobz
    /// table. safe to run repeatedly; refuses to run until every live media
    /// blob has a blake3 hash (see `blobz backfill-blake3`).
    MigrateToReliquary,

    /// one-shot migration of grimoire's pre-haruspex auth tables
    /// (user_accountz, user_credentialz, user_peer_nodez, knock_requestz,
    /// invite_codez) into haruspex's own database. legacy WebAuthn challenges
    /// are skipped. reruns can reimport other auth records removed earlier.
    MigrateToHaruspex,

    /// back up and restore the databases, config and node identity key
    Backup {
        #[command(subcommand)]
        action: plumbing::BackupAction,
    },

    /// take coordinated offline SQLite backups for the account cutover.
    /// this does not migrate accounts or media.
    BackupAccountCutover,

    /// restore both account databases from an offline backup. this overwrites
    /// current data after saving a safety backup; stop all apps first.
    RestoreAccountCutover {
        /// backup directory to restore
        #[arg(long, conflicts_with_all = ["resume", "rollback"], required_unless_present_any = ["resume", "rollback"])]
        backup: Option<std::path::PathBuf>,
        /// resume an interrupted restore
        #[arg(long, conflicts_with = "rollback")]
        resume: bool,
        /// return both databases to the safety backup made before restoring
        #[arg(long)]
        rollback: bool,
        /// acknowledge that current database contents will be replaced
        #[arg(long, required = true)]
        confirm_overwrite: bool,
    },

    /// inspect legacy media account references and identity mappings before
    /// cutover. stop writers for a coordinated report; startup runs migrations.
    AuditAccountReferences,

    /// one-shot backfill of instance-scope haruspex RoleGrant rows from
    /// grimoire's legacy user_accountz.role column; reruns overwrite shared
    /// instance grants and must only be run while legacy roles are authoritative.
    BackfillInstanceGrants,

    /// Sync operations (send-to-remote: album/song/playlist receive routes)
    Sync {
        #[command(subcommand)]
        action: plumbing::SyncAction,
    },

    /// Radio (live audio streaming over iroh)
    Radio {
        #[command(subcommand)]
        action: plumbing::RadioAction,
    },

    /// debug: load a single file into the libmpv player and log every
    /// event for N seconds - outside the Tauri app entirely, to isolate
    /// a playback stall from the full charnel/WKWebView process.
    #[cfg(feature = "libmpv-playback")]
    PlayerSmokeTest {
        /// audio or video file path to load
        path: std::path::PathBuf,
        /// how long to watch for events before exiting
        #[arg(long, default_value_t = 15)]
        seconds: u64,
    },

    /// Start HTTP server and/or P2P endpoint based on config
    Serve {
        /// Path to configuration file (overrides --config global flag)
        #[arg(long, short = 'c')]
        config: Option<std::path::PathBuf>,
    },

    /// Start HTTP server only (ignores server.enabled config)
    Http {
        /// Path to configuration file (overrides --config global flag)
        #[arg(long, short = 'c')]
        config: Option<std::path::PathBuf>,
    },

    /// Start P2P endpoint only (ignores federation.enabled config)
    P2p {
        /// Path to configuration file (overrides --config global flag)
        #[arg(long, short = 'c')]
        config: Option<std::path::PathBuf>,
    },

    /// launch rathole TUI, or manage pending remote connections.
    ///
    /// with no subcommand: opens the interactive rathole TUI client.
    /// with a subcommand (add-remote, list-pending, check, remove-pending):
    /// manages the local list of pending remote connection attempts.
    Rathole {
        #[command(subcommand)]
        action: Option<plumbing::RatholeRemoteAction>,
        /// start directly in the `--player` cenotaph-compatible
        /// pairing view (see docs/rathole-headless-player-plan.md).
        #[arg(long)]
        player: bool,
    },
}

/// run the cli to completion. parses argv (or honors the override
/// list when called via `run_with_args`) and dispatches to the
/// matching subcommand. expects to be polled inside a tokio runtime.
pub async fn run() -> Result<()> {
    let cli = Cli::parse();
    run_with(cli).await
}

/// like `run` but accepts a pre-built `Cli` (lets callers inject a
/// custom argv vector — useful for the tauri passthrough where the
/// host process may want to munge args before dispatch).
pub async fn run_with(mut cli: Cli) -> Result<()> {
    // no subcommand → default to launching rathole (the tui client),
    // honoring the top-level `--player` shorthand.
    // this lets users just type `rathole` (or `rathole --player`) with no
    // subcommand.
    if cli.command.is_none() {
        cli.command = Some(Commands::Rathole {
            action: None,
            player: cli.player,
        });
    }
    let command = cli.command.expect("command set above");
    // rebuild a local view so the rest of this function can use a
    // non-Option `command` field unchanged.
    struct Cli2 {
        config: Option<std::path::PathBuf>,
        json_output: bool,
        command: Commands,
    }
    let cli = Cli2 {
        config: cli.config,
        json_output: cli.json_output,
        command,
    };

    // first-run wizard: when launching rathole and no config file
    // exists at the resolved path, run the setup wizard before
    // doing anything else. on success the wizard creates the config
    // + db + admin user, and we fall through to the normal init
    // path which just attaches to the freshly-created install.
    if matches!(cli.command, Commands::Rathole { action: None, .. }) {
        let cfg_path = cli
            .config
            .clone()
            .unwrap_or_else(|| std::path::PathBuf::from("freqhole-config.toml"));
        if !cfg_path.exists() {
            match rathole::wizard::run(cfg_path.clone()).await {
                Ok(result) => {
                    eprintln!("setup complete. config: {}", result.config_path);
                    if let Some(api_key) = &result.api_key {
                        eprintln!("admin api key (save this): {api_key}");
                    }
                    if let Some(invite) = &result.invite_code {
                        eprintln!("invite code: {invite}");
                    }
                }
                Err(e) => {
                    return Err(anyhow::anyhow!("setup wizard failed: {e}"));
                }
            }
        }
    }

    // server commands handle their own initialization
    let serve_mode = match &cli.command {
        Commands::Serve { config } => Some((config.clone(), server::ServeMode::Auto)),
        Commands::Http { config } => Some((config.clone(), server::ServeMode::HttpOnly)),
        Commands::P2p { config } => Some((config.clone(), server::ServeMode::P2pOnly)),
        _ => None,
    };

    if let Some((config, mode)) = serve_mode {
        let config_path = config
            .or(cli.config)
            .unwrap_or_else(|| std::path::PathBuf::from("freqhole-config.toml"));

        let options = server::ServerOptions { config_path, mode };
        return server::run_server(options).await;
    }

    // Check if this command needs config/database initialization
    let needs_init = !matches!(
        cli.command,
        Commands::Setup(_)
            | Commands::Backup { .. }
            | Commands::BackupAccountCutover
            | Commands::RestoreAccountCutover { .. }
            | Commands::Config {
                action: plumbing::ConfigAction::Storage { .. },
                ..
            }
            | Commands::Config {
                action: plumbing::ConfigAction::Init { .. },
                ..
            }
            | Commands::Config {
                action: plumbing::ConfigAction::Validate,
                ..
            }
    );

    // Initialize config and database for most commands
    if needs_init {
        grimoire::init_config(cli.config.clone())
            .map_err(|e| anyhow::anyhow!("Failed to initialize config: {}", e))?;

        // initialize database (pool warmup + migrations + views) once at startup
        grimoire::database::initialize()
            .await
            .map_err(|e| anyhow::anyhow!("Failed to initialize database: {}", e))?;
        grimoire::database::run_migrations()
            .await
            .map_err(|e| anyhow::anyhow!("Failed to run migrations: {}", e))?;
    }

    // Initialize tracing (use config log level if available, else default to "info")
    // Note: file logging is handled by server::run_server() for the server command
    let log_level = if needs_init {
        grimoire::config::get_config().logging.level.clone()
    } else {
        "info".to_string()
    };
    let env_filter = tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| {
        // start with the configured log level, then suppress noisy internal
        // warnings from samod's connection lifecycle (benign "nonexistent
        // connection" warnings that fire during normal sync churn)
        tracing_subscriber::EnvFilter::new(format!(
            "{},samod_core::actors::hub::state=error,samod_core::actors::hub::connection=error,noq_proto::connection=error",
            log_level
        ))
    });

    // tui commands (rathole) take over the terminal, so logging to stdout
    // would corrupt the rendered ui. write to <data_dir>/rathole.log instead.
    let is_tui_command = matches!(cli.command, Commands::Rathole { action: None, .. });
    if is_tui_command && needs_init {
        let log_path = grimoire::config::get_config().data_dir.join("rathole.log");
        match grimoire::log_file::LogFile::open(
            &log_path,
            grimoire::config::get_config().logging.max_lines,
        ) {
            Ok(file) => {
                let file_layer = tracing_subscriber::fmt::layer()
                    .with_writer(file)
                    .with_ansi(false);
                // mirror into rathole's in-memory ring buffer so
                // the `/logs` slash command can show recent log
                // lines without reading the on-disk file.
                let ring = rathole::log_buffer::install();
                let ring_layer = tracing_subscriber::fmt::layer()
                    .with_writer(ring)
                    .with_ansi(false);
                let _ = tracing_subscriber::registry()
                    .with(env_filter)
                    .with(file_layer)
                    .with(ring_layer)
                    .try_init();
            }
            Err(e) => {
                eprintln!(
                    "warning: could not open {:?} for logging ({e}); tui logs will be silenced",
                    log_path
                );
                // even without a file, install the ring buffer so
                // /logs still works (in-memory only).
                let ring = rathole::log_buffer::install();
                let ring_layer = tracing_subscriber::fmt::layer()
                    .with_writer(ring)
                    .with_ansi(false);
                let _ = tracing_subscriber::registry()
                    .with(env_filter)
                    .with(ring_layer)
                    .try_init();
            }
        }
    } else {
        // log to stderr, not stdout - commands with `--json-output` write
        // their json response to stdout, and a log line landing there would
        // corrupt it for any caller parsing that output.
        let _ = tracing_subscriber::registry()
            .with(env_filter)
            .with(tracing_subscriber::fmt::layer().with_writer(std::io::stderr))
            .try_init();
    }

    let json_output = cli.json_output;

    match cli.command {
        Commands::Setup(args) => {
            commands::setup::run(args).await?;
        }
        Commands::Config { action } => {
            plumbing::handle_config(action, json_output, cli.config.clone()).await?;
        }
        Commands::Jobs { action } => {
            plumbing::handle_jobs(action, json_output).await?;
        }
        Commands::Database { action } => {
            plumbing::handle_database(action, json_output).await?;
        }
        Commands::Music { action } => {
            plumbing::handle_music(action, json_output).await?;
        }
        Commands::Video { action } => {
            plumbing::handle_video(action, json_output).await?;
        }
        Commands::Wordlist { action } => {
            plumbing::handle_wordlist(action, json_output).await?;
        }
        Commands::Users { action } => {
            plumbing::handle_users(action, json_output).await?;
        }
        Commands::Maintenance { action } => {
            plumbing::handle_maintenance(action, json_output, cli.config.clone()).await?;
        }
        Commands::Analytics { action } => {
            plumbing::handle_analytics(action, json_output).await?;
        }
        Commands::DirTags { action } => {
            plumbing::handle_dir_tags(action, json_output).await?;
        }
        Commands::Federation { action } => {
            plumbing::handle_federation(action, json_output).await?;
        }
        Commands::Blobz { action } => {
            plumbing::handle_blobz(action, json_output).await?;
        }
        Commands::MigrateToReliquary => {
            plumbing::handle_migrate_to_reliquary(json_output).await?;
        }
        Commands::MigrateToHaruspex => {
            plumbing::handle_migrate_to_haruspex(json_output).await?;
        }
        Commands::Backup { action } => {
            // no config or database init: init takes a shared data lease that
            // would block a restore, and a restore must precede any migration.
            plumbing::handle_backup(action, cli.config.clone(), json_output).await?;
        }
        Commands::BackupAccountCutover => {
            let config = grimoire::config::find_config(cli.config.clone())?;
            plumbing::handle_backup_account_cutover(&config, json_output).await?;
        }
        Commands::RestoreAccountCutover {
            backup,
            resume,
            rollback,
            confirm_overwrite,
        } => {
            let config = grimoire::config::find_config(cli.config.clone())?;
            let action = match (backup, resume, rollback, confirm_overwrite) {
                (Some(backup), false, false, true) => {
                    grimoire::cutover::haruspex::AccountRestoreAction::Restore(backup)
                }
                (None, true, false, true) => {
                    grimoire::cutover::haruspex::AccountRestoreAction::Resume
                }
                (None, false, true, true) => {
                    grimoire::cutover::haruspex::AccountRestoreAction::Rollback
                }
                _ => anyhow::bail!(
                    "choose one of --backup, --resume or --rollback and confirm with --confirm-overwrite"
                ),
            };
            plumbing::handle_restore_account_cutover(&config, action, json_output).await?;
        }
        Commands::AuditAccountReferences => {
            plumbing::handle_audit_account_references(json_output).await?;
        }
        Commands::BackfillInstanceGrants => {
            plumbing::handle_backfill_instance_grants(json_output).await?;
        }
        Commands::Sync { action } => {
            plumbing::handle_sync(action, json_output).await?;
        }
        Commands::Radio { action } => {
            plumbing::handle_radio(action, json_output).await?;
        }
        #[cfg(feature = "libmpv-playback")]
        Commands::PlayerSmokeTest { path, seconds } => {
            plumbing::handle_player_smoke_test(path, seconds).await?;
        }
        Commands::Serve { .. } | Commands::Http { .. } | Commands::P2p { .. } => {
            // handled above with early return
            unreachable!()
        }
        Commands::Rathole {
            action: None,
            player,
        } => {
            rathole::run(rathole::LaunchOpts {
                config: cli.config.clone(),
                serve_capable: true,
                player,
            })
            .await
            .map_err(|e| anyhow::anyhow!("rathole exited with error: {e}"))?;
        }
        Commands::Rathole {
            action: Some(action),
            ..
        } => {
            plumbing::handle_rathole_remote(action, json_output).await?;
        }
    }

    Ok(())
}
