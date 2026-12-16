//! Configuration module for grimoire
//!
//! Provides configuration loading, validation, and global storage.
//! Config files use TOML format (supports comments).

use serde::{Deserialize, Deserializer, Serialize};
use std::path::{Path, PathBuf};
use std::sync::{OnceLock, RwLock};
use thiserror::Error;
use toml_edit::{value, Array, DocumentMut};

// Global config - can be reloaded at runtime
static CONFIG: OnceLock<RwLock<GrimoireConfig>> = OnceLock::new();

/// `(ffmpeg, ffprobe)` bundled binary paths, or `None` for either that
/// isn't actually bundled - see `BUNDLED_FFMPEG_RESOLVER`.
type BundledFfmpegResolverFn = fn() -> (Option<PathBuf>, Option<PathBuf>);

// optional hook for a platform-bundled ffmpeg/ffprobe pair (e.g. tauri's
// mpv-runtime bundle on macOS/windows - see client/charnel/src-tauri's
// `bundled_ffmpeg_paths`), registered once at app startup before
// `init_config` runs. CLI/server never register one, so `resolve_media_paths`
// below just falls through to the historical bare "ffmpeg" PATH lookup.
static BUNDLED_FFMPEG_RESOLVER: OnceLock<BundledFfmpegResolverFn> = OnceLock::new();

/// registers a callback that returns `(ffmpeg, ffprobe)` bundled binary
/// paths, consulted by `init_config` whenever `media.ffmpeg_path`/
/// `ffprobe_path` are left empty/unset in the config file - lets a fresh
/// or explicitly-cleared config mean "use whatever's bundled" instead of
/// baking in a concrete path at config-generation time (see
/// `resolve_media_paths`). only the first registration wins - call this
/// once, early, before `init_config`.
pub fn set_bundled_ffmpeg_resolver(f: BundledFfmpegResolverFn) {
    let _ = BUNDLED_FFMPEG_RESOLVER.set(f);
}

/// fills in `media.ffmpeg_path`/`ffprobe_path` when the config left them
/// empty/unset: prefers whatever `set_bundled_ffmpeg_resolver` supplies,
/// falling back to the bare "ffmpeg" PATH lookup (ffmpeg_path's historical
/// default) or leaving ffprobe disabled (its historical default) when no
/// resolver is registered or it returns `None`. called once, right after
/// loading the config file, so every later read of `config.media.*_path`
/// already sees the fully-resolved value - no call site elsewhere needs
/// to know about bundling at all.
fn resolve_media_paths(media: &mut MediaConfig) {
    let (bundled_ffmpeg, bundled_ffprobe) = BUNDLED_FFMPEG_RESOLVER
        .get()
        .map(|f| f())
        .unwrap_or((None, None));

    if media.ffmpeg_path.trim().is_empty() {
        media.ffmpeg_path = bundled_ffmpeg
            .map(|p| p.display().to_string())
            .unwrap_or_else(|| "ffmpeg".to_string());
    }
    // empty string counts as "unset" here too (not just `None`) - a
    // config written with `ffprobe_path = ""` (explicit empty, rather
    // than the key being absent/commented out) should still mean "auto".
    if media
        .ffprobe_path
        .as_deref()
        .is_none_or(|p| p.trim().is_empty())
    {
        media.ffprobe_path = bundled_ffprobe.map(|p| p.display().to_string());
    }
}

/// Main grimoire configuration
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GrimoireConfig {
    /// Data directory - base directory for all data
    pub data_dir: PathBuf,
    /// Database configuration
    pub database: DatabaseConfig,
    /// Media processing and categorization
    pub media: MediaConfig,
    /// MusicBrainz integration
    pub musicbrainz: MusicBrainzConfig,
    /// last.fm integration (optional)
    #[serde(default)]
    pub lastfm: LastFmConfig,
    /// theaudiodb integration (optional)
    #[serde(default)]
    pub audiodb: AudioDbConfig,
    /// Logging configuration
    pub logging: LoggingConfig,
    /// Server configuration (optional - only needed for server mode)
    #[serde(default)]
    pub server: Option<ServerConfig>,
    /// Federation/P2P configuration (optional - for peer-to-peer music sharing)
    #[serde(default)]
    pub federation: Option<FederationConfig>,
    /// Radio streaming configuration (optional - only when broadcasting).
    #[serde(default)]
    pub radio: Option<crate::radio::config::RadioConfig>,
    /// Client UI configuration (optional). knobs that only the
    /// frontend cares about (queue limits, etc.) — fetched by the
    /// charnel host via a tauri command on app boot.
    #[serde(default)]
    pub client: Option<ClientConfig>,
    /// background job processor configuration (concurrency, etc.)
    #[serde(default)]
    pub jobs: JobsConfig,

    /// rathole's `--player`/`/player` pairing-screen image rendering
    /// (qr code, now-playing album art). all fields optional; omit the
    /// whole section to accept defaults.
    #[serde(default)]
    pub player_pairing: PlayerPairingConfig,

    /// rathole-only: listens on a local unix domain socket for simple
    /// newline-delimited media-control commands (e.g. physical buttons
    /// wired to a raspberry pi, forwarded by a small script that writes
    /// to the socket). off by default - opt in by adding
    /// `[control_socket]\nenabled = true` to the config. no network
    /// exposure risk (filesystem-permission-gated, local machine only).
    #[serde(default)]
    pub control_socket: ControlSocketConfig,

    /// new-version update checks (queries github releases). off by default;
    /// opt-in via the setup wizard or by adding `[updates]\nenabled = true`.
    #[serde(default)]
    pub updates: UpdatesConfig,

    /// database/config backups: where they go and how many to keep.
    #[serde(default)]
    pub backup: BackupConfig,
    /// Path this config was loaded from. Set by `init_config`; not
    /// (de)serialized. Used by admin handlers that need to write changes
    /// back to disk without re-running cwd-based config discovery.
    #[serde(default, skip)]
    pub loaded_from: Option<PathBuf>,
}

/// how rathole's `--player`/`/player` pairing screen renders the QR
/// code and now-playing album art. all fields optional - omit the
/// `[player_pairing]` section to accept defaults.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PlayerPairingConfig {
    /// when `true`, the `freqhole-player/1` pairing endpoint auto-starts
    /// on launch, same as passing `--player` (in addition to the
    /// existing `federation.enabled` auto-start trigger) - lets a
    /// headless player device come back up in pairing mode after a
    /// reboot without needing the cli flag every time. default `false`
    /// (unchanged behavior: pairing only starts via `--player`, `/player`,
    /// or `federation.enabled`). toggleable live from the player
    /// settings screen (persists to this config file, takes effect on
    /// the next launch).
    #[serde(default)]
    pub enabled: bool,
    /// "terminal" (default): render directly in the ratatui frame as
    /// unicode text - the qr code via a dedicated qr renderer (1:1 with
    /// the qr's modules), now-playing art via `ratatui-image`'s
    /// halfblocks fallback (works on any console, no protocol
    /// detection needed). no extra process, no display-region question.
    /// "framebuffer": show a real raster image instead (qr rendered to a
    /// png, or the album-art file directly) via the same mpv
    /// `ShowImage` path already used for video/still-image playback -
    /// higher fidelity, but whether it can share the physical display
    /// with ratatui's own text is an open hardware question (see
    /// docs/rathole-headless-player-plan.md).
    #[serde(default)]
    pub image_mode: ImageDisplayMode,
}

/// see [`PlayerPairingConfig::image_mode`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImageDisplayMode {
    #[default]
    Terminal,
    Framebuffer,
}

/// see [`GrimoireConfig::control_socket`].
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ControlSocketConfig {
    /// enable the unix domain socket media-control listener (default `false`).
    #[serde(default)]
    pub enabled: bool,
    /// socket path - defaults to `~/rathole-control.sock` (home dir) when
    /// unset - see `grimoire::control_socket::resolve_socket_path`.
    #[serde(default)]
    pub socket_path: Option<String>,
}

/// new-version update check configuration. when enabled, the app
/// periodically queries the github releases api to see if a newer
/// freqhole release exists. off by default; opt-in via the setup
/// wizard or by adding `[updates]\nenabled = true` to the config.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UpdatesConfig {
    /// enable new-version checks (default: false)
    #[serde(default)]
    pub enabled: bool,
}

/// where backups go and how many automatic ones to keep. see `grimoire::backup`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupConfig {
    /// directory backups are written to. when unset, a `backups` directory
    /// inside the data directory is used.
    #[serde(default)]
    pub dir: Option<PathBuf>,
    /// how many automatic pre-migration backups to keep, newest first. `-1`
    /// keeps every one, `0` turns them off. manual backups are never pruned.
    #[serde(default = "default_keep_pre_migration")]
    pub keep_pre_migration: i64,
}

fn default_keep_pre_migration() -> i64 {
    10
}

impl Default for BackupConfig {
    fn default() -> Self {
        Self {
            dir: None,
            keep_pre_migration: default_keep_pre_migration(),
        }
    }
}

/// Database configuration
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DatabaseConfig {
    /// SQLite database filename (stored in data_dir)
    pub filename: String,
    /// Maximum number of connections in the pool (default: 5)
    #[serde(default = "default_max_connections")]
    pub max_connections: u32,
    /// Timeout in seconds when acquiring a connection from the pool (default: 120)
    /// increase this on slower hardware (e.g. Raspberry Pi) to avoid pool timeout errors
    #[serde(default = "default_acquire_timeout_seconds")]
    pub acquire_timeout_seconds: u64,
    /// Idle timeout in seconds before closing unused connections (default: 300)
    #[serde(default = "default_idle_timeout_seconds")]
    pub idle_timeout_seconds: u64,
    /// optional override for reliquary's own sqlite database file path (the
    /// media blob storage library, a sibling of grimoire's own database
    /// file). when unset, defaults to `reliquary.db` under data_dir.
    #[serde(default)]
    pub reliquary_db_path: Option<PathBuf>,
}

/// Media processing configuration
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaConfig {
    /// Maximum file size for filesystem storage (bytes)
    #[serde(default = "default_max_fs_file_size")]
    pub max_fs_file_size: u64,
    /// Supported audio file formats
    #[serde(default = "default_supported_audio_formats")]
    pub supported_audio_formats: Vec<String>,
    /// Path to ffmpeg binary. empty string (the default) means "use
    /// whatever's bundled for this platform if anything (see
    /// `set_bundled_ffmpeg_resolver`), else bare `ffmpeg` via PATH" -
    /// resolved once at config-load time in `resolve_media_paths`, so
    /// every other read of this field already sees a concrete runnable
    /// value. set explicitly to pin a specific binary (e.g.
    /// "/usr/local/bin/ffmpeg") - an explicit value always wins over
    /// whatever's bundled.
    #[serde(default = "default_ffmpeg_path")]
    pub ffmpeg_path: String,
    /// Path to ffprobe binary, used as a fallback for duration extraction
    /// when lofty can't determine duration. `None` (the default) means
    /// "use whatever's bundled if anything, else the fallback is
    /// skipped" - same resolution-at-load-time as `ffmpeg_path` above.
    /// set explicitly to pin a specific binary, or to a real path even
    /// when nothing's bundled.
    #[serde(default)]
    pub ffprobe_path: Option<String>,
    /// Path to the `mpv` binary, used by rathole's tty shell (shells out
    /// to mpv rather than linking libmpv2 - see that module for why).
    /// defaults to bare `"mpv"` via PATH; set explicitly to pin a
    /// specific binary.
    #[serde(default = "default_mpv_path")]
    pub mpv_path: String,
    /// Args for extracting duration via ffprobe (placeholder: {input})
    /// output must be a single line with duration in seconds (float).
    #[serde(default = "default_ffprobe_duration_args")]
    pub ffprobe_duration_args: String,
    /// Args for extracting file properties via ffprobe (placeholder: {input})
    /// output must be JSON with format and streams sections.
    #[serde(default = "default_ffprobe_properties_args")]
    pub ffprobe_properties_args: String,
    /// Args for extracting album art (placeholders: {input}, {output})
    #[serde(default = "default_extract_album_art_args")]
    pub extract_album_art_args: String,
    /// Args for generating waveform (placeholders: {input}, {output})
    #[serde(default = "default_generate_waveform_args")]
    pub generate_waveform_args: String,
    /// Skip importing duplicate songs during scan
    #[serde(default = "default_skip_duplicates")]
    pub skip_duplicates: bool,
    /// Generate CSV report of skipped duplicates during scan
    #[serde(default = "default_generate_scan_duplicate_report")]
    pub generate_scan_duplicate_report: bool,
    /// Thumbnail sizes to generate (in pixels, square thumbnails)
    /// thumbnails are always generated when images are created (scan/upload)
    #[serde(default = "default_thumbnail_sizes")]
    pub thumbnail_sizes: Vec<u32>,
    /// Enable on-demand thumbnail generation via /api/blobs/{id}/thumb/{size}
    /// when disabled (default), the endpoint returns 404 if thumbnail doesn't exist
    /// when enabled, thumbnails are generated lazily on first request
    #[serde(default)]
    pub thumbnail_on_demand_enabled: bool,
    /// Supported video file formats
    #[serde(default = "default_supported_video_formats")]
    pub supported_video_formats: Vec<String>,
    /// Args for extracting video duration/resolution/codec via ffprobe
    /// (placeholder: {input}). output must be JSON with format and streams sections.
    #[serde(default = "default_ffprobe_video_properties_args")]
    pub ffprobe_video_properties_args: String,
    /// Args for extracting a poster frame from a video (placeholders: {input}, {output})
    #[serde(default = "default_extract_video_poster_args")]
    pub extract_video_poster_args: String,
    /// Enable video transcoding (`TranscodeVideo` job). requires ffmpeg to
    /// be installed. when disabled, imported videos are only ever served in
    /// their originally-uploaded format/codec.
    #[serde(default = "default_true")]
    pub transcode_video_enabled: bool,
    /// Renditions produced by the TranscodeVideo job (ignored when
    /// `transcode_video_enabled` is false). each rendition supplies its own
    /// full ffmpeg args (placeholders: {input}, {output}).
    #[serde(default = "default_video_transcode_renditions")]
    pub video_transcode_renditions: Vec<VideoRenditionConfig>,
}

/// one rendition produced by the `TranscodeVideo` job. `args` is a full
/// ffmpeg args template (placeholders: {input}, {output}) - scale/bitrate/
/// codec choices all live in the args string itself, so profiles can be as
/// simple (just a codec swap) or specific (fixed resolution + bitrate) as
/// the operator wants.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VideoRenditionConfig {
    pub label: String,
    pub args: String,
    /// output file extension (no leading dot) - must match whatever
    /// container/muxer `args` actually produces (e.g. `-f mp4` -> "mp4",
    /// `-f webm` -> "webm"), since it's used both for the output filename
    /// ffmpeg writes to and the blob's stored filename/mime.
    #[serde(default = "default_rendition_extension")]
    pub extension: String,
    /// target video codec (e.g. "h264", "vp9") - used to skip transcoding
    /// when the source video already uses this codec. optional; when unset,
    /// always transcode.
    #[serde(default)]
    pub target_codec: Option<String>,
    /// target container format (e.g. "mp4", "matroska,webm") - used to skip
    /// transcoding when the source video already uses this container. optional;
    /// when unset, always transcode. matches against ffprobe's format_name
    /// (which can be a comma-separated list of synonyms, e.g. "matroska,webm").
    #[serde(default)]
    pub target_container: Option<String>,
}

fn default_max_connections() -> u32 {
    5
}

fn default_acquire_timeout_seconds() -> u64 {
    120
}

fn default_idle_timeout_seconds() -> u64 {
    300
}

fn default_ffmpeg_path() -> String {
    // empty = "not explicitly configured" - resolved in `resolve_media_paths`
    // (bundled binary if available, else bare "ffmpeg" via PATH).
    String::new()
}

fn default_mpv_path() -> String {
    "mpv".to_string()
}

/// yt-dlp precheck command template - shared by `generate_config_template`
/// (fresh config) and `set_ytdlp_path` (re-pointing an existing config at a
/// new yt-dlp binary), so both stay in sync.
fn ytdlp_precheck_command(ytdlp_path: &str) -> String {
    format!("{} --print-json --no-download", ytdlp_path)
}

/// yt-dlp fetch command template - see `ytdlp_precheck_command`.
fn ytdlp_fetch_command(ytdlp_path: &str) -> String {
    format!(
        "{} --ignore-errors --extract-audio --audio-format mp3 --audio-quality 0 --add-metadata --embed-thumbnail --no-overwrites --output %(uploader)s-%(title)s-[%(id)s].%(ext)s --newline --progress --progress-template \"download:%(info.id)s|%(progress.status)s|%(progress.downloaded_bytes)s|%(progress.total_bytes_estimate)s|%(progress.filename)s\" --progress-template \"postprocess:%(info.id)s|%(progress.status)s\" --print after_move:filepath",
        ytdlp_path
    )
}

/// yt-dlp video fetch command template - the `[server.fetch_video]`
/// counterpart of `ytdlp_fetch_command` (downloads full video+audio
/// instead of extracting audio only). used by `generate_config_template`
/// and `set_ytdlp_path`, so both stay in sync.
fn ytdlp_video_fetch_command(ytdlp_path: &str) -> String {
    format!(
        "{} --ignore-errors --format bestvideo+bestaudio/best --merge-output-format mp4 --add-metadata --no-overwrites --output %(uploader)s-%(title)s-[%(id)s].%(ext)s --newline --progress --progress-template \"download:%(info.id)s|%(progress.status)s|%(progress.downloaded_bytes)s|%(progress.total_bytes_estimate)s|%(progress.filename)s\" --progress-template \"postprocess:%(info.id)s|%(progress.status)s\" --print after_move:filepath",
        ytdlp_path
    )
}

/// recover the configured yt-dlp binary's own path - not its own config
/// field (see `ytdlp_precheck_command`'s doc comment), so this just takes
/// the first shell-word of whichever `fetch_command`/`precheck_command`
/// it can find one in (`fetch_video` preferred, since the UI that needs
/// this - the cookies.txt helper panel - leans video-first, but either
/// domain's command was written by the same `set_ytdlp_path`/
/// `generate_config_template` templates, so they always agree). `None`
/// when fetching isn't configured at all yet.
pub fn get_ytdlp_path(config: &GrimoireConfig) -> Option<String> {
    let server = config.server.as_ref()?;
    let command = server
        .fetch_video
        .as_ref()
        .and_then(|fc| {
            fc.fetch_command
                .as_deref()
                .or(fc.precheck_command.as_deref())
        })
        .or_else(|| {
            server.fetch_music.as_ref().and_then(|fc| {
                fc.fetch_command
                    .as_deref()
                    .or(fc.precheck_command.as_deref())
            })
        })?;
    shell_words::split(command)
        .ok()
        .and_then(|parts| parts.into_iter().next())
}

fn default_ffprobe_duration_args() -> String {
    "-v quiet -show_entries format=duration -of csv=p=0 {input}".to_string()
}

fn default_ffprobe_properties_args() -> String {
    "-v quiet -print_format json -show_format -show_streams {input}".to_string()
}

fn default_extract_album_art_args() -> String {
    "-i {input} -an -vcodec mjpeg -vframes 1 -q:v 2 -y {output}".to_string()
}

fn default_generate_waveform_args() -> String {
    "-i {input} -filter_complex \"color=black:s=800x200[bg];[0:a]showwavespic=s=800x200:colors=0xff00ff[fg];[bg][fg]overlay=format=auto\" -frames:v 1 -y {output}"
        .to_string()
}

fn default_skip_duplicates() -> bool {
    true
}

fn default_true() -> bool {
    true
}

fn default_generate_scan_duplicate_report() -> bool {
    false
}

fn default_thumbnail_sizes() -> Vec<u32> {
    vec![50, 200]
}

fn default_max_fs_file_size() -> u64 {
    1073741824 // 1GB
}

fn default_supported_audio_formats() -> Vec<String> {
    vec![
        "mp3".to_string(),
        "ogg".to_string(),
        "wav".to_string(),
        "flac".to_string(),
        "m4a".to_string(),
        "aif".to_string(),
        "aiff".to_string(),
    ]
}

fn default_supported_video_formats() -> Vec<String> {
    vec![
        "mp4".to_string(),
        "mkv".to_string(),
        "webm".to_string(),
        "mov".to_string(),
        "avi".to_string(),
    ]
}

fn default_ffprobe_video_properties_args() -> String {
    "-v quiet -print_format json -show_format -show_streams {input}".to_string()
}

fn default_extract_video_poster_args() -> String {
    "-i {input} -ss {seek} -vframes 1 -q:v 2 -y {output}".to_string()
}

fn default_rendition_extension() -> String {
    "mp4".to_string()
}

fn default_video_transcode_renditions() -> Vec<VideoRenditionConfig> {
    // single widely-compatible profile: h264 + aac, no forced resolution
    // or bitrate (keeps the source's own size/bitrate, just swaps codecs).
    //
    // `-pix_fmt yuv420p` is load-bearing, not cosmetic: without it, a
    // 10-bit source (common for HEVC/HDR rips - `libx264` otherwise just
    // inherits the source's bit depth) silently produces "H.264 High 10"
    // output instead of standard 8-bit H.264. that's a real, valid h264
    // stream by every check this job already does (codec name, container,
    // exit code, non-empty file) - it just isn't a profile any browser's
    // decoder (hardware or software) actually supports, so playback still
    // fails with the exact same NotSupportedError/media-error-4 a fully
    // incompatible codec would - confirmed live via `ffprobe` on a
    // generated rendition that still wouldn't play.
    //
    // `-force_key_frames expr:gte(t,n_forced*3)`: a keyframe at least every
    // 3s (scene-cut keyframes still allowed in between). x264's default
    // ~10s spacing means radio can't stream-copy the rendition - its
    // fragments can only be cut at keyframes - so it would have to be
    // re-encoded in real time instead (see `radio::source_probe`). also
    // makes seeking in the regular player snappier, for a few percent of
    // file size.
    vec![VideoRenditionConfig {
        label: "compatible".to_string(),
        args: CURRENT_VIDEO_TRANSCODE_ARGS.to_string(),
        extension: default_rendition_extension(),
        target_codec: Some("h264".to_string()),
        target_container: Some("mp4".to_string()),
    }]
}

/// MusicBrainz integration configuration
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MusicBrainzConfig {
    /// Enable MusicBrainz API integration (default: false)
    #[serde(default)]
    pub enabled: bool,
    /// preferred country code for release tiebreaks. matched case-sensitively
    /// against MB `release.country`. "XW" (worldwide) always outranks any
    /// specific country, so this only affects the second-place tier.
    /// default: "US"
    #[serde(default = "default_mb_preferred_country")]
    pub preferred_country: String,
}

fn default_mb_preferred_country() -> String {
    "US".to_string()
}
impl Default for MusicBrainzConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            preferred_country: default_mb_preferred_country(),
        }
    }
}

/// last.fm web api integration. requires a free api key from
/// <https://www.last.fm/api/account/create>.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct LastFmConfig {
    /// enable last.fm enrichment (default: false)
    #[serde(default)]
    pub enabled: bool,
    /// last.fm api key. write-style endpoints would also need a shared
    /// secret, but read-only enrichment only needs this.
    #[serde(default)]
    pub api_key: String,
}

/// theaudiodb integration. test key `123` is the public free key for low
/// volume non-commercial requests; donate at theaudiodb.com to get a real
/// key. `AUDIODB_API_KEY` env var overrides any value here.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioDbConfig {
    /// enable theaudiodb enrichment (default: false)
    #[serde(default)]
    pub enabled: bool,
    /// api key (default: "123", the public free key)
    #[serde(default = "default_audiodb_api_key")]
    pub api_key: String,
}

impl Default for AudioDbConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            api_key: default_audiodb_api_key(),
        }
    }
}

fn default_audiodb_api_key() -> String {
    "123".to_string()
}

/// how a custom iroh relay url is used by p2p endpoints.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum RelayModeConfig {
    /// use only the custom `relay_urls`; no fallback to the public relay.
    CustomOnly,
    /// prefer the custom `relay_urls` but keep the public iroh relay as fallback.
    PreferCustom,
    /// use the public iroh relay only (historical default behavior).
    #[default]
    Default,
}

/// federation/p2p configuration for peer-to-peer music sharing
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct FederationConfig {
    /// enable federation features (default: false)
    #[serde(default)]
    pub enabled: bool,
    /// haruspex (supabase) url for peer coordination
    /// e.g., "http://127.0.0.1:54321" for local dev or "https://xxx.supabase.co"
    #[serde(default)]
    pub haruspex_url: String,
    /// haruspex (supabase) anon/publishable key (not the service role key!)
    #[serde(default)]
    pub haruspex_anon_key: String,
    /// automatically create freqhole users for authenticated peers on first request
    /// when true: p2p request from known node_id creates user with default_role
    /// when false: users must be synced manually via cli or admin ui
    #[serde(default)]
    pub auto_create_users: bool,
    /// role for accounts created without an explicit role: auto-created
    /// peers, and any invite, knock or request that does not name one. one of
    /// the role names ("viewer", "member", "admin"). a missing or unrecognized
    /// value means the least privileged role, and "root" is refused the same
    /// way, so no setting can make new accounts root.
    #[serde(default = "default_federation_role")]
    pub default_role: String,
    /// maximum message size in mb for p2p requests (default: 10)
    /// this does not apply to blob streaming, only json message payloads.
    #[serde(default = "default_max_message_size_mb")]
    pub max_message_size_mb: u32,
    /// maximum upload size in mb for p2p file uploads (default: 2500)
    /// larger files will be rejected with an error response.
    #[serde(default = "default_max_upload_size_mb")]
    pub max_upload_size_mb: u32,
    /// allow unknown peers to "knock" and request access (default: false)
    /// when true: unauthenticated p2p peers can send a knock request
    /// requests are stored and can be approved/rejected via cli or tauri wizard
    #[serde(default)]
    pub knocking_enabled: bool,
    /// optional: bind the iroh endpoint to a specific UDP port for port forwarding
    /// when set: iroh binds to this local UDP port instead of a random one
    /// useful for users without UPnP who manually forward a UDP port in their router
    /// the same port should be forwarded on the router (UDP, external:same -> internal:same)
    #[serde(default)]
    pub bind_port: Option<u16>,
    /// optional: custom iroh http relay server url(s) for all p2p endpoints.
    /// when non-empty and `relay_mode` is `custom_only` or `prefer_custom`, the
    /// iroh endpoint routes through these relays instead of (or before) the
    /// public n0/iroh relay. example: `["https://relay.example.com"]`.
    #[serde(default)]
    pub relay_urls: Vec<String>,
    /// how to use `relay_urls`. defaults to `default` (public iroh relay only,
    /// the historical behavior). `custom_only` uses only `relay_urls`;
    /// `prefer_custom` uses `relay_urls` but keeps the public relay as fallback.
    #[serde(default)]
    pub relay_mode: RelayModeConfig,
    /// resolve/advertise peers over mdns/dns-sd when they're on the same lan
    /// (haruspex's `augur` module), alongside the public n0 relay + dns/pkarr
    /// lookup above. default: true - lan discovery only reaches devices
    /// already on the same local network, so there's no real cost to
    /// leaving it on; a setup-flow toggle for this is a future addition.
    #[serde(default = "default_true")]
    pub lan_discovery: bool,
    /// remote admin configuration (`freqhole-admin/1` ALPN).
    /// when absent or `enabled = false`, incoming admin connections are
    /// rejected. see docs/wizard-remote-admin.md.
    #[serde(default)]
    pub remote_admin: Option<RemoteAdminConfig>,
}

/// remote admin configuration for the `freqhole-admin/1` ALPN
///
/// opt-in. when `enabled = false` (default), the admin ALPN handler rejects
/// all incoming connections regardless of role. when `enabled = true`, the
/// connecting peer must (a) resolve to a User with `role == Admin` and
/// (b) appear in `allowed_node_ids` if that list is non-empty.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct RemoteAdminConfig {
    /// main switch for the admin ALPN (default: false)
    #[serde(default)]
    pub enabled: bool,
    /// optional explicit allowlist of admin peer node IDs.
    /// empty list = allow any peer that resolves to an admin user.
    /// non-empty list = require both role==admin AND node_id membership.
    #[serde(default)]
    pub allowed_node_ids: Vec<String>,
    /// maximum admin message size in mb (default: 16)
    #[serde(default = "default_admin_max_message_size_mb")]
    pub max_message_size_mb: u32,
}

fn default_admin_max_message_size_mb() -> u32 {
    16
}

impl RemoteAdminConfig {
    /// max message size in bytes
    pub fn max_message_size_bytes(&self) -> usize {
        (self.max_message_size_mb as usize) * 1024 * 1024
    }

    /// is this peer node id allowed?
    /// returns true when the allowlist is empty (admin role check still
    /// applies elsewhere) or when the node id is explicitly listed.
    pub fn is_allowed_node(&self, node_id: &str) -> bool {
        self.allowed_node_ids.is_empty() || self.allowed_node_ids.iter().any(|n| n == node_id)
    }
}

fn default_federation_role() -> String {
    String::new()
}

fn default_max_message_size_mb() -> u32 {
    10
}

fn default_max_upload_size_mb() -> u32 {
    5000
}

impl FederationConfig {
    /// Get the max message size in bytes
    pub fn max_message_size_bytes(&self) -> usize {
        (self.max_message_size_mb as usize) * 1024 * 1024
    }

    /// Get the max upload size in bytes
    pub fn max_upload_size_bytes(&self) -> usize {
        (self.max_upload_size_mb as usize) * 1024 * 1024
    }
}

/// Logging configuration
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoggingConfig {
    /// Log level: trace, debug, info, warn, error
    pub level: String,
    /// Log file path (relative to data_dir or absolute)
    /// default: "freqhole.log"
    /// set to empty string "" to disable file logging
    #[serde(default = "default_log_file")]
    pub log_file: String,
    /// maximum lines retained in each log file
    #[serde(default = "default_log_max_lines")]
    pub max_lines: usize,
}

fn default_log_max_lines() -> usize {
    10_000
}

fn default_log_file() -> String {
    "freqhole.log".to_string()
}

/// Server configuration
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerConfig {
    /// Enable HTTP server (default: true when section exists)
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Server display name
    pub name: String,
    /// Server version (semantic versioning recommended)
    pub version: String,
    /// Optional server description
    pub description: Option<String>,
    /// Server host to bind to
    pub host: String,
    /// Server port to bind to
    pub port: u16,
    /// Authentication configuration
    pub auth: AuthConfig,
    /// Static file serving configuration
    pub static_files: StaticFilesConfig,
    /// Fetch music configuration
    #[serde(default)]
    pub fetch_music: Option<FetchMusicConfig>,
    /// Fetch video configuration
    #[serde(default)]
    pub fetch_video: Option<FetchVideoConfig>,
    /// Start job processor in server (default: false)
    /// When enabled, server spawns a background task to process jobs
    /// When disabled, jobs must be processed via CLI (freqhole jobs run-processor)
    #[serde(default)]
    pub start_job_runner: bool,
    /// Optional path to server image (served publicly for remote identification)
    /// Path is relative to data_dir unless absolute
    pub image_path: Option<PathBuf>,
    /// Blob ID for the server image (for P2P transport)
    /// Set automatically when using `freqhole config update-server-image`
    #[serde(default)]
    pub image_blob_id: Option<String>,
}

/// Authentication configuration
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthConfig {
    /// Enable WebAuthn passkey authentication (requires binary built with webauthn feature)
    #[serde(default)]
    pub webauthn_enabled: bool,
    /// Session max age in seconds (0 or negative = never expire)
    #[serde(default)]
    pub session_max_age_seconds: i64,
    /// Session cookie mode: "auto", "lax", or "none" (default: "auto")
    /// - auto: dual cookies for maximum compatibility (HTTP same-site + HTTPS cross-site)
    /// - lax: single cookie with SameSite=Lax (same-site only)
    /// - none: single cookie with SameSite=None + Secure (HTTPS cross-site only)
    #[serde(default = "default_session_cookie_mode")]
    pub session_cookie_mode: String,
    /// Allowed origins for CORS and WebAuthn
    /// Use "any" to allow any origin (reflects request origin, does not use *)
    /// If not specified, only same-origin requests work
    #[serde(default)]
    pub allowed_origins: Vec<String>,
    /// TTL in minutes for p2p webauthn challenges stored in sqlite.
    /// challenges older than this are rejected and purged. default: 15.
    #[serde(default = "default_webauthn_challenge_ttl_minutes")]
    pub webauthn_challenge_ttl_minutes: u32,
}

fn default_webauthn_challenge_ttl_minutes() -> u32 {
    15
}

fn default_session_cookie_mode() -> String {
    "auto".to_string()
}

/// Session cookie mode for browser authentication
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionCookieMode {
    /// Dual cookies: SameSite=Lax for HTTP + SameSite=None+Secure for HTTPS
    Auto,
    /// Single cookie with SameSite=Lax
    Lax,
    /// Single cookie with SameSite=None + Secure=true
    None,
}

impl SessionCookieMode {
    #[allow(clippy::should_implement_trait)]
    pub fn from_str(s: &str) -> Option<Self> {
        match s.to_lowercase().as_str() {
            "auto" => Some(Self::Auto),
            "lax" => Some(Self::Lax),
            "none" => Some(Self::None),
            _ => Option::None,
        }
    }
}

impl AuthConfig {
    /// Check if an origin is allowed
    /// Returns true if:
    /// - allowed_origins contains "any"
    /// - allowed_origins contains the exact origin
    pub fn is_origin_allowed(&self, origin: &str) -> bool {
        self.allowed_origins
            .iter()
            .any(|o| o == "any" || o == origin)
    }

    /// Check if "any" origin is configured
    pub fn allows_any_origin(&self) -> bool {
        self.allowed_origins.iter().any(|o| o == "any")
    }
}

/// Extract rp_id (hostname) from an origin URL
/// e.g., "http://localhost:1420" -> "localhost"
/// e.g., "https://music.freqhole.net" -> "music.freqhole.net"
pub fn extract_rp_id(origin: &str) -> Option<String> {
    url::Url::parse(origin)
        .ok()
        .and_then(|u| u.host_str().map(|s| s.to_string()))
}

/// Static file serving configuration
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StaticFilesConfig {
    /// Enable static file serving
    pub enabled: bool,
    /// Directory to serve static files from (relative to data_dir or absolute)
    pub directory: Option<PathBuf>,
}

/// Client-only UI configuration. read by the charnel tauri host and
/// surfaced to the spume frontend via `get_client_config`. nothing
/// in the server / cli paths consumes these.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClientConfig {
    /// Maximum number of songs allowed in the play queue. when an
    /// add would exceed this, the ui prompts the user to either
    /// trim from the head or cancel. default: 150.
    #[serde(default = "default_queue_size_limit")]
    pub queue_size_limit: u32,
}

impl Default for ClientConfig {
    fn default() -> Self {
        Self {
            queue_size_limit: default_queue_size_limit(),
        }
    }
}

fn default_queue_size_limit() -> u32 {
    150
}

/// background job processor configuration.
///
/// `max_concurrency` controls how many jobs run in parallel. `None`
/// (or `0`) means "auto" — pick a sensible value from the host's
/// available parallelism (capped to avoid swamping sqlite writers).
/// any positive value pins the worker count explicitly.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct JobsConfig {
    /// max number of jobs run in parallel. omit / null / 0 = auto
    /// (uses `std::thread::available_parallelism()`, capped at 8).
    #[serde(default)]
    pub max_concurrency: Option<u32>,
}

impl JobsConfig {
    /// resolve the configured value to a concrete worker count.
    /// auto = available parallelism, capped at 8 to keep sqlite
    /// write contention manageable; never returns 0.
    pub fn resolved_max_concurrency(&self) -> usize {
        let explicit = self.max_concurrency.unwrap_or(0);
        if explicit > 0 {
            return explicit as usize;
        }
        let auto = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4);
        auto.clamp(1, 8)
    }
}

/// Fetch music configuration
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FetchMusicConfig {
    /// Enable media fetching functionality
    pub enabled: bool,
    /// Absolute path where fetched files are temporarily stored
    #[serde(default, deserialize_with = "deserialize_optional_output_dir")]
    pub output_dir: Option<String>,
    /// Command to extract metadata without downloading (for precheck/deduplication)
    pub precheck_command: Option<String>,
    /// Command to actually fetch media files
    pub fetch_command: Option<String>,
}

/// Fetch video configuration (same shape as `FetchMusicConfig`)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FetchVideoConfig {
    /// Enable media fetching functionality
    pub enabled: bool,
    /// Absolute path where fetched files are temporarily stored
    #[serde(default, deserialize_with = "deserialize_optional_output_dir")]
    pub output_dir: Option<String>,
    /// Command to extract metadata without downloading (for precheck/deduplication)
    pub precheck_command: Option<String>,
    /// Command to actually fetch media files
    pub fetch_command: Option<String>,
}

const LEGACY_FETCH_OUTPUT_DIR_PLACEHOLDER: &str = "/path/to/fetch/directory";

fn deserialize_optional_output_dir<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: Deserializer<'de>,
{
    let value = Option::<String>::deserialize(deserializer)?;
    Ok(value.filter(|path| !path.trim().is_empty() && path != LEGACY_FETCH_OUTPUT_DIR_PLACEHOLDER))
}

impl ServerConfig {
    /// Get all allowed origins
    pub fn get_allowed_origins(&self) -> &[String] {
        &self.auth.allowed_origins
    }

    /// Check if an origin is allowed (delegates to AuthConfig)
    pub fn is_origin_allowed(&self, origin: &str) -> bool {
        self.auth.is_origin_allowed(origin)
    }
}

impl GrimoireConfig {
    /// Load config from file
    pub fn load<P: AsRef<Path>>(path: P) -> Result<Self, ConfigError> {
        let path_ref = path.as_ref();
        let content = std::fs::read_to_string(path_ref).map_err(|e| ConfigError::FileNotFound {
            path: path_ref.display().to_string(),
            error: e.to_string(),
        })?;

        let config: GrimoireConfig =
            toml::from_str(&content).map_err(|e| ConfigError::ParseError(e.to_string()))?;

        config.validate()?;
        Ok(config)
    }

    /// Validate configuration
    fn validate(&self) -> Result<(), ConfigError> {
        // Validate logging level
        let valid_levels = ["trace", "debug", "info", "warn", "error"];
        if !valid_levels.contains(&self.logging.level.as_str()) {
            return Err(ConfigError::InvalidValue(format!(
                "Invalid log level: '{}'. Must be one of: {}",
                self.logging.level,
                valid_levels.join(", ")
            )));
        }

        // Validate database filename is not empty
        if self.database.filename.is_empty() {
            return Err(ConfigError::InvalidValue(
                "database.filename cannot be empty".to_string(),
            ));
        }

        // Validate server config if present
        if let Some(server) = &self.server {
            // Validate static_files.directory when set and enabled
            // when enabled=true + no directory → embedded assets are served
            // when enabled=true + directory set → directory must be valid
            if server.static_files.enabled {
                if let Some(ref dir) = server.static_files.directory {
                    if !dir.is_absolute() {
                        return Err(ConfigError::InvalidValue(format!(
                            "server.static_files.directory must be an absolute path when enabled, got: {}",
                            dir.display()
                        )));
                    }
                    if !dir.exists() {
                        return Err(ConfigError::InvalidValue(format!(
                            "server.static_files.directory does not exist: {}",
                            dir.display()
                        )));
                    }
                    if !dir.is_dir() {
                        return Err(ConfigError::InvalidValue(format!(
                            "server.static_files.directory is not a directory: {}",
                            dir.display()
                        )));
                    }
                }
                // if directory is None, embedded assets will be served - no validation needed
            }

            // Validate fetch_music.output_dir is absolute when enabled
            if let Some(ref fetch) = server.fetch_music {
                if fetch.enabled {
                    if let Some(ref output_dir) = fetch.output_dir {
                        let path = Path::new(output_dir);
                        if !path.is_absolute() {
                            return Err(ConfigError::InvalidValue(format!(
                                "server.fetch_music.output_dir must be an absolute path when enabled, got: {}",
                                output_dir
                            )));
                        }
                    }
                }
            }

            // Validate fetch_video.output_dir is absolute when enabled
            if let Some(ref fetch) = server.fetch_video {
                if fetch.enabled {
                    if let Some(ref output_dir) = fetch.output_dir {
                        let path = Path::new(output_dir);
                        if !path.is_absolute() {
                            return Err(ConfigError::InvalidValue(format!(
                                "server.fetch_video.output_dir must be an absolute path when enabled, got: {}",
                                output_dir
                            )));
                        }
                    }
                }
            }

            // Validate session_cookie_mode
            if SessionCookieMode::from_str(&server.auth.session_cookie_mode).is_none() {
                return Err(ConfigError::InvalidValue(format!(
                    "server.auth.session_cookie_mode must be 'auto', 'lax', or 'none', got: '{}'",
                    server.auth.session_cookie_mode
                )));
            }
        }

        Ok(())
    }

    /// Get path to SQLite database file
    pub fn database_path(&self) -> PathBuf {
        self.data_dir.join(&self.database.filename)
    }

    /// get path to reliquary's own sqlite database file (media blob storage
    /// domain library). defaults to `reliquary.db` under data_dir; override
    /// via `[database] reliquary_db_path` in the config file.
    pub fn reliquary_db_path(&self) -> PathBuf {
        self.database
            .reliquary_db_path
            .clone()
            .unwrap_or_else(|| self.data_dir.join("reliquary.db"))
    }

    /// Get path to blob data SQLite database file
    /// derives from main database filename: grimoire.db → grimoire-blobdata.db
    pub fn blob_data_path(&self) -> PathBuf {
        let stem = std::path::Path::new(&self.database.filename)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("grimoire");
        let ext = std::path::Path::new(&self.database.filename)
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("db");
        self.data_dir.join(format!("{}-blobdata.{}", stem, ext))
    }

    /// directory backups are written to: `[backup] dir`, else `backups` inside
    /// the data dir.
    pub fn backup_dir(&self) -> PathBuf {
        self.backup
            .dir
            .clone()
            .unwrap_or_else(|| self.data_dir.join("backups"))
    }

    /// Get path to temp directory
    pub fn temp_dir(&self) -> PathBuf {
        self.data_dir.join("tmp")
    }

    /// Get path to the (permanent) video renditions directory - unlike
    /// `temp_dir()`, files here are referenced by a `media_blobz.local_path`
    /// and must not be cleaned up as scratch space.
    pub fn renditions_dir(&self) -> PathBuf {
        self.data_dir.join("renditions")
    }

    /// Get path to freqhole-blobz directory (iroh-blobs FsStore)
    pub fn freqhole_blobz_path(&self) -> PathBuf {
        self.data_dir.join("freqhole-blobz")
    }

    /// Get path to wordlist file
    pub fn wordlist_path(&self) -> PathBuf {
        self.data_dir.join("wordlist.txt")
    }

    /// Get path to federation credentials file
    pub fn federation_credentials_path(&self) -> PathBuf {
        self.data_dir.join("federation-creds.toml")
    }

    /// Get path to log file
    /// returns None if log_file is empty (file logging disabled)
    /// returns absolute path resolved from data_dir if relative
    pub fn log_file_path(&self) -> Option<PathBuf> {
        if self.logging.log_file.is_empty() {
            return None;
        }
        let path = PathBuf::from(&self.logging.log_file);
        if path.is_absolute() {
            Some(path)
        } else {
            Some(self.data_dir.join(&self.logging.log_file))
        }
    }
}

/// Initialize a minimal in-memory config for unit tests.
///
/// idempotent and safe to call from multiple tests; later calls
/// overwrite the installed config via the inner RwLock. only
/// intended for #[cfg(test)] callers — production code should use
/// `init_config(...)`.
#[doc(hidden)]
pub fn init_config_for_tests() {
    let mut config = GrimoireConfig {
        data_dir: PathBuf::from("/tmp/grimoire-test"),
        database: DatabaseConfig {
            filename: "test.db".to_string(),
            max_connections: default_max_connections(),
            acquire_timeout_seconds: default_acquire_timeout_seconds(),
            idle_timeout_seconds: default_idle_timeout_seconds(),
            reliquary_db_path: None,
        },
        media: MediaConfig {
            max_fs_file_size: default_max_fs_file_size(),
            supported_audio_formats: default_supported_audio_formats(),
            ffmpeg_path: default_ffmpeg_path(),
            ffprobe_path: None,
            mpv_path: default_mpv_path(),
            ffprobe_duration_args: default_ffprobe_duration_args(),
            ffprobe_properties_args: default_ffprobe_properties_args(),
            extract_album_art_args: default_extract_album_art_args(),
            generate_waveform_args: default_generate_waveform_args(),
            skip_duplicates: default_skip_duplicates(),
            generate_scan_duplicate_report: default_generate_scan_duplicate_report(),
            thumbnail_sizes: default_thumbnail_sizes(),
            thumbnail_on_demand_enabled: false,
            supported_video_formats: default_supported_video_formats(),
            ffprobe_video_properties_args: default_ffprobe_video_properties_args(),
            extract_video_poster_args: default_extract_video_poster_args(),
            transcode_video_enabled: true,
            video_transcode_renditions: default_video_transcode_renditions(),
        },
        musicbrainz: MusicBrainzConfig::default(),
        lastfm: LastFmConfig::default(),
        audiodb: AudioDbConfig::default(),
        logging: LoggingConfig {
            level: "info".to_string(),
            log_file: String::new(),
            max_lines: default_log_max_lines(),
        },
        server: None,
        federation: None,
        radio: None,
        client: None,
        jobs: JobsConfig::default(),
        player_pairing: PlayerPairingConfig::default(),
        control_socket: ControlSocketConfig::default(),
        updates: UpdatesConfig::default(),
        backup: BackupConfig::default(),
        loaded_from: None,
    };
    resolve_media_paths(&mut config.media);
    match CONFIG.get() {
        Some(lock) => {
            *lock.write().unwrap() = config;
        }
        None => {
            let _ = CONFIG.set(RwLock::new(config));
        }
    }
}

/// Initialize or reload global config from file path
///
/// First call initializes the config. Subsequent calls reload from disk,
/// allowing runtime config changes (e.g., toggling federation).
pub fn init_config(path: Option<PathBuf>) -> Result<(), ConfigError> {
    let config_path = find_config(path)?;
    crate::storage_migration::prepare_startup(&config_path)
        .map_err(|e| ConfigError::StorageMigration(format!("{e:#}")))?;
    let mut config = GrimoireConfig::load(&config_path)?;
    config.loaded_from = Some(config_path);
    resolve_media_paths(&mut config.media);

    match CONFIG.get() {
        Some(lock) => {
            // reload existing config
            *lock.write().unwrap() = config;
        }
        None => {
            // first init
            let _ = CONFIG.set(RwLock::new(config));
        }
    }
    Ok(())
}

/// Get the path to the currently-loaded config file (set by init_config).
/// Returns None if config hasn't been initialized yet.
pub fn get_config_path() -> Option<PathBuf> {
    CONFIG
        .get()
        .and_then(|lock| lock.read().unwrap().loaded_from.clone())
}

/// Check if config has been initialized
pub fn is_config_initialized() -> bool {
    CONFIG.get().is_some()
}

/// Get a clone of the global config (available after init_config)
///
/// Returns a cloned GrimoireConfig. This allows the config to be
/// used across await points without Send issues.
pub fn get_config() -> GrimoireConfig {
    CONFIG
        .get()
        .expect("Config not initialized - call init_config first")
        .read()
        .unwrap()
        .clone()
}

/// try to find a config file
///
/// search order:
/// 1. explicit path if provided (e.g. from --config flag)
/// 2. ./freqhole-config.toml (current directory)
pub fn find_config(explicit_path: Option<PathBuf>) -> Result<PathBuf, ConfigError> {
    // 1. explicit path (e.g. from --config flag)
    if let Some(path) = explicit_path {
        if path.exists() {
            return Ok(path);
        }
        return Err(ConfigError::FileNotFound {
            path: path.display().to_string(),
            error: "specified config file does not exist".to_string(),
        });
    }

    // 2. ./freqhole-config.toml in current directory
    let local = PathBuf::from("freqhole-config.toml");
    if local.exists() {
        return Ok(local);
    }

    Err(ConfigError::NotFound)
}

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("storage migration: {0}")]
    StorageMigration(String),
    #[error("Config file not found: {path}\nError: {error}")]
    FileNotFound { path: String, error: String },

    #[error("Failed to parse config: {0}")]
    ParseError(String),

    #[error("Invalid config value: {0}")]
    InvalidValue(String),

    #[error("Config already initialized")]
    AlreadyInitialized,

    #[error("Config file already exists: {0}")]
    FileExists(String),

    #[error("Failed to create config: {0}")]
    CreateFailed(String),

    #[error(
        "no config file found. searched:\n  \
         - ./freqhole-config.toml\n\n\
         try running: config init"
    )]
    NotFound,
}

/// create a new config file with default values
///
/// # arguments
/// * `output_path` - Where to write the config file (default: ./freqhole-config.toml)
/// * `data_dir` - Data directory to use in config (default: ./data)
/// * `force` - Overwrite existing file if it exists
///
/// # returns
/// the path where the config was written
pub fn create_config(
    output_path: Option<PathBuf>,
    data_dir: Option<PathBuf>,
    force: bool,
) -> Result<PathBuf, ConfigError> {
    create_config_with_server_info(output_path, data_dir, force, None, None)
}

/// Create a config file with custom server info
///
/// # Arguments
/// * `output_path` - Where to write the config
/// * `data_dir` - Data directory path
/// * `force` - Overwrite existing file
/// * `server_name` - Human-readable server name
/// * `server_port` - Server listen port
pub fn create_config_with_server_info(
    output_path: Option<PathBuf>,
    data_dir: Option<PathBuf>,
    force: bool,
    server_name: Option<String>,
    server_port: Option<u16>,
) -> Result<PathBuf, ConfigError> {
    create_config_full(
        output_path,
        data_dir,
        force,
        server_name,
        server_port,
        None,  // description
        None,  // image_path
        false, // ytdlp_available
        None,  // fetch_music_dir
        None,  // allowed_origins
        None,  // ffmpeg_path
        None,  // ffprobe_path
        None,  // ytdlp_path
        None,  // server_enabled (use template default: true)
        None,  // federation_enabled (use template default: false)
        None,  // knocking_enabled (use template default: false)
        None,  // remote_admin_enabled (use template default: false)
        None,  // radio_enabled (use template default: false)
        None,  // fetch_music_enabled (use template default: false)
    )
}

/// Create a config file with full customization options
///
/// # Arguments
/// * `output_path` - Where to write the config
/// * `data_dir` - Data directory path
/// * `force` - Overwrite existing file
/// * `server_name` - Human-readable server name
/// * `server_port` - Server listen port
/// * `image_path` - Optional path to server icon image
/// * `ytdlp_available` - Whether yt-dlp is available for downloads
/// * `fetch_music_dir` - Optional custom directory for fetched/uploaded music (defaults to data_dir/fetch)
/// * `allowed_origins` - Optional list of allowed origins for CORS/WebAuthn (None = derive from port, vec!["any"] = allow any)
/// * `ffmpeg_path` - Optional absolute path to ffmpeg binary
/// * `ffprobe_path` - Optional absolute path to ffprobe binary
/// * `ytdlp_path` - Optional absolute path to yt-dlp binary
/// * `server_enabled` - Optional server enabled flag (default: true)
/// * `federation_enabled` - Optional federation enabled flag (default: false)
/// * `knocking_enabled` - Optional knocking enabled flag (default: false)
/// * `remote_admin_enabled` - Optional federation.remote_admin enabled flag (default: false)
/// * `radio_enabled` - Optional radio enabled flag (default: false)
/// * `fetch_music_enabled` - Optional server.fetch_music enabled flag (default: false)
#[allow(clippy::too_many_arguments)]
pub fn create_config_full(
    output_path: Option<PathBuf>,
    data_dir: Option<PathBuf>,
    force: bool,
    server_name: Option<String>,
    server_port: Option<u16>,
    description: Option<String>,
    image_path: Option<String>,
    ytdlp_available: bool,
    fetch_music_dir: Option<PathBuf>,
    allowed_origins: Option<Vec<String>>,
    ffmpeg_path: Option<PathBuf>,
    ffprobe_path: Option<PathBuf>,
    ytdlp_path: Option<PathBuf>,
    server_enabled: Option<bool>,
    federation_enabled: Option<bool>,
    knocking_enabled: Option<bool>,
    remote_admin_enabled: Option<bool>,
    radio_enabled: Option<bool>,
    fetch_music_enabled: Option<bool>,
) -> Result<PathBuf, ConfigError> {
    let path = output_path.unwrap_or_else(|| PathBuf::from("freqhole-config.toml"));
    let data = data_dir.unwrap_or_else(|| PathBuf::from("./data"));
    let port = server_port.unwrap_or(8081);

    // check if file exists
    if path.exists() && !force {
        return Err(ConfigError::FileExists(path.display().to_string()));
    }

    // create parent directories if needed
    if let Some(parent) = path.parent() {
        if !parent.exists() {
            std::fs::create_dir_all(parent).map_err(|e| {
                ConfigError::CreateFailed(format!("failed to create directory: {}", e))
            })?;
        }
    }

    // create fetch directory for downloads
    let fetch_dir = fetch_music_dir.unwrap_or_else(|| data.join("fetch"));
    std::fs::create_dir_all(&fetch_dir).map_err(|e| {
        ConfigError::CreateFailed(format!("failed to create fetch directory: {}", e))
    })?;

    // generate config content
    let config_content = generate_config_template(
        &data,
        server_name.as_deref().unwrap_or("freqhole"),
        port,
        description.as_deref(),
        image_path.as_deref(),
        ytdlp_available,
        &fetch_dir,
        allowed_origins.as_deref(),
        ffmpeg_path.as_deref(),
        ffprobe_path.as_deref(),
        ytdlp_path.as_deref(),
        server_enabled,
        federation_enabled,
        knocking_enabled,
        remote_admin_enabled,
        radio_enabled,
        fetch_music_enabled,
    );

    // write file
    std::fs::write(&path, config_content)
        .map_err(|e| ConfigError::CreateFailed(format!("failed to write config: {}", e)))?;

    Ok(path)
}

/// embedded config template (from assets/config/freqhole-config.toml)
/// this is the base template with all comments preserved
pub(crate) const CONFIG_TEMPLATE: &str = include_str!("../../assets/config/freqhole-config.toml");

/// Generate config file content with given parameters
/// uses toml_edit to modify the template while preserving comments
#[allow(clippy::too_many_arguments)]
fn generate_config_template(
    data_dir: &Path,
    server_name: &str,
    server_port: u16,
    description: Option<&str>,
    image_path: Option<&str>,
    ytdlp_available: bool,
    fetch_dir: &Path,
    allowed_origins: Option<&[String]>,
    ffmpeg_path: Option<&Path>,
    ffprobe_path: Option<&Path>,
    ytdlp_path: Option<&Path>,
    server_enabled: Option<bool>,
    federation_enabled: Option<bool>,
    knocking_enabled: Option<bool>,
    remote_admin_enabled: Option<bool>,
    radio_enabled: Option<bool>,
    fetch_music_enabled: Option<bool>,
) -> String {
    let mut doc = CONFIG_TEMPLATE
        .parse::<DocumentMut>()
        .expect("embedded config template should be valid TOML");

    // update data_dir
    doc["data_dir"] = value(data_dir.display().to_string());

    // update media section with absolute paths if provided
    if let Some(media) = doc["media"].as_table_mut() {
        if let Some(path) = ffmpeg_path {
            media["ffmpeg_path"] = value(path.display().to_string());
        }
        if let Some(path) = ffprobe_path {
            media["ffprobe_path"] = value(path.display().to_string());
        }
    }

    // update server section
    doc["server"]["name"] = value(server_name);
    doc["server"]["version"] = value(env!("CARGO_PKG_VERSION"));
    doc["server"]["port"] = value(server_port as i64);

    // set or remove description
    if let Some(d) = description {
        if d.is_empty() {
            doc["server"]
                .as_table_mut()
                .map(|t| t.remove("description"));
        } else {
            doc["server"]["description"] = value(d);
        }
    }

    // set or remove image_path
    if let Some(path) = image_path {
        doc["server"]["image_path"] = value(path);
    } else {
        // remove the key if no image path provided (template has a commented example)
        doc["server"].as_table_mut().map(|t| t.remove("image_path"));
    }

    // update allowed_origins for both CORS and WebAuthn
    let mut origins = Array::new();
    if let Some(custom_origins) = allowed_origins {
        // use provided origins
        for origin in custom_origins {
            origins.push(origin.clone());
        }
    } else {
        // default: server port + localhost:1420 (tauri dev)
        origins.push(format!("http://localhost:{}", server_port));
        origins.push("http://localhost:1420".to_string());
    }
    if let Some(auth) = doc["server"]["auth"].as_table_mut() {
        auth["allowed_origins"] = value(origins);
    }

    // update fetch_music. explicit toggle wins; otherwise keep the
    // previous behavior (enable when yt-dlp is available).
    doc["server"]["fetch_music"]["enabled"] = value(fetch_music_enabled.unwrap_or(ytdlp_available));
    doc["server"]["fetch_music"]["output_dir"] = value(fetch_dir.display().to_string());

    // update fetch_video the same way - same toggle/directory as
    // fetch_music (one "enable fetching" setup step turns both on), since
    // it was previously left off and unconfigured (empty output_dir)
    // regardless of the music fetch setting, making it hard to discover.
    doc["server"]["fetch_video"]["enabled"] = value(fetch_music_enabled.unwrap_or(ytdlp_available));
    doc["server"]["fetch_video"]["output_dir"] = value(fetch_dir.display().to_string());

    // update fetch commands with absolute yt-dlp path if provided
    if let Some(ytdlp) = ytdlp_path {
        let ytdlp_str = ytdlp.display().to_string();
        if let Some(fetch_music) = doc["server"]["fetch_music"].as_table_mut() {
            fetch_music["precheck_command"] = value(ytdlp_precheck_command(&ytdlp_str));
            fetch_music["fetch_command"] = value(ytdlp_fetch_command(&ytdlp_str));
        }
        if let Some(fetch_video) = doc["server"]["fetch_video"].as_table_mut() {
            fetch_video["precheck_command"] = value(ytdlp_precheck_command(&ytdlp_str));
            fetch_video["fetch_command"] = value(ytdlp_video_fetch_command(&ytdlp_str));
        }
    }

    // set server.enabled (default: true in template)
    if let Some(enabled) = server_enabled {
        doc["server"]["enabled"] = value(enabled);
    }

    // set federation.enabled (default: false in template)
    if let Some(enabled) = federation_enabled {
        doc["federation"]["enabled"] = value(enabled);
    }

    // set federation.knocking_enabled (default: false in template)
    if let Some(enabled) = knocking_enabled {
        doc["federation"]["knocking_enabled"] = value(enabled);
    }

    // set federation.remote_admin.enabled (default: false in template)
    if let Some(enabled) = remote_admin_enabled {
        doc["federation"]["remote_admin"]["enabled"] = value(enabled);
    }

    // set radio.enabled (default: false in template)
    if let Some(enabled) = radio_enabled {
        doc["radio"]["enabled"] = value(enabled);
    }

    doc.to_string()
}

/// read config directly from file (bypasses the cached CONFIG)
///
/// useful when the config file may have changed since startup.
pub fn read_config_from_file(config_path: &Path) -> Result<GrimoireConfig, ConfigError> {
    let content = std::fs::read_to_string(config_path).map_err(|e| ConfigError::FileNotFound {
        path: config_path.display().to_string(),
        error: e.to_string(),
    })?;

    toml::from_str(&content)
        .map_err(|e| ConfigError::ParseError(format!("failed to parse config: {}", e)))
}

/// set config values using dot-path keys (preserves comments and formatting)
///
/// key paths use dots to navigate nested tables: "server.static_files.enabled"
/// intermediate tables are created if they don't exist.
///
/// NOTE: key paths are validated at runtime only - typos won't cause compile errors.
/// the resulting config is validated after writing to catch structural issues.
///
/// # example
/// ```ignore
/// set_config_values(&path, &[
///     ("server.static_files.enabled", true.into()),
///     ("server.static_files.directory", "/path/to/dir".into()),
/// ])?;
/// ```
pub fn set_config_values(
    config_path: &Path,
    updates: &[(&str, toml_edit::Value)],
) -> Result<(), ConfigError> {
    let content = std::fs::read_to_string(config_path).map_err(|e| ConfigError::FileNotFound {
        path: config_path.display().to_string(),
        error: e.to_string(),
    })?;

    let mut doc = content
        .parse::<DocumentMut>()
        .map_err(|e| ConfigError::ParseError(format!("failed to parse config: {}", e)))?;

    for (key_path, val) in updates {
        set_nested_value(&mut doc, key_path, val.clone())?;
    }

    std::fs::write(config_path, doc.to_string())
        .map_err(|e| ConfigError::CreateFailed(format!("failed to write config: {}", e)))?;

    // refresh in-memory CONFIG so subsequent get_config() calls see the
    // updated values immediately (without requiring a process restart).
    // we only refresh if the config has been initialized — callers using
    // set_config_values during setup may run before init_config.
    if is_config_initialized() {
        if let Err(e) = init_config(Some(config_path.to_path_buf())) {
            tracing::warn!("failed to reload config after set_config_values: {}", e);
        }
    }

    Ok(())
}

/// re-point an existing config's `media.ffmpeg_path` (and, if given,
/// `media.ffprobe_path`) at a user-picked binary - used by the settings
/// UI's "select ffmpeg binary" flow when the configured ffmpeg can't be
/// found on `PATH` anymore. only touches those two keys, so any other
/// customization in the config file is left untouched.
pub fn set_ffmpeg_path(
    config_path: &Path,
    ffmpeg_path: &Path,
    ffprobe_path: Option<&Path>,
) -> Result<(), ConfigError> {
    let mut updates: Vec<(&str, toml_edit::Value)> = vec![(
        "media.ffmpeg_path",
        ffmpeg_path.display().to_string().into(),
    )];
    if let Some(path) = ffprobe_path {
        updates.push(("media.ffprobe_path", path.display().to_string().into()));
    }
    set_config_values(config_path, &updates)
}

/// re-point an existing config's yt-dlp binary at a user-picked path -
/// used by the settings UI's "select yt-dlp binary" flow when the
/// configured yt-dlp can't be found on `PATH` anymore. yt-dlp's path
/// isn't its own config field (see `ytdlp_precheck_command`/
/// `ytdlp_fetch_command`/`ytdlp_video_fetch_command`) - it's baked into
/// `server.fetch_music` and `server.fetch_video`'s `precheck_command`/
/// `fetch_command` templates, so this regenerates all four from the
/// canonical templates with the new path. this mirrors what
/// `generate_config_template` does for a fresh config, which means
/// any hand-customized args in those four commands get reset to the
/// defaults - acceptable since this is only invoked when yt-dlp
/// couldn't be found at all (nothing was working anyway).
pub fn set_ytdlp_path(config_path: &Path, ytdlp_path: &Path) -> Result<(), ConfigError> {
    let ytdlp_str = ytdlp_path.display().to_string();
    set_config_values(
        config_path,
        &[
            (
                "server.fetch_music.precheck_command",
                ytdlp_precheck_command(&ytdlp_str).into(),
            ),
            (
                "server.fetch_music.fetch_command",
                ytdlp_fetch_command(&ytdlp_str).into(),
            ),
            (
                "server.fetch_video.precheck_command",
                ytdlp_precheck_command(&ytdlp_str).into(),
            ),
            (
                "server.fetch_video.fetch_command",
                ytdlp_video_fetch_command(&ytdlp_str).into(),
            ),
        ],
    )
}

/// convenience wrapper for the rathole repl: set both autostart
/// toggles (`server.enabled` + `federation.enabled`) in one call so
/// callers don't have to depend on `toml_edit` directly. takes
/// effect on the next process launch; current subprocesses (if any)
/// are unaffected and must be stopped separately.
pub fn set_autostart(
    config_path: &Path,
    server_enabled: bool,
    federation_enabled: bool,
) -> Result<(), ConfigError> {
    set_config_values(
        config_path,
        &[
            ("server.enabled", server_enabled.into()),
            ("federation.enabled", federation_enabled.into()),
        ],
    )
}

/// convenience wrapper for rathole's player-pairing settings screen:
/// persist [`PlayerPairingConfig::enabled`] so pairing mode auto-starts
/// (or stops auto-starting) on the next launch.
pub fn set_player_pairing_enabled(config_path: &Path, enabled: bool) -> Result<(), ConfigError> {
    set_config_values(config_path, &[("player_pairing.enabled", enabled.into())])
}

/// convenience wrapper for rathole's player-pairing settings screen:
/// persist [`ControlSocketConfig::enabled`] - takes effect on the next
/// launch (the listener isn't live start/stop-able mid-session today).
pub fn set_control_socket_enabled(config_path: &Path, enabled: bool) -> Result<(), ConfigError> {
    set_config_values(config_path, &[("control_socket.enabled", enabled.into())])
}

/// convenience wrapper for rathole's player-pairing settings screen:
/// persist [`PlayerPairingConfig::image_mode`] ("terminal" or
/// "framebuffer") - takes effect immediately (no restart needed), since
/// the pairing view reads `get_config()` fresh on every render.
pub fn set_player_pairing_image_mode(
    config_path: &Path,
    mode: ImageDisplayMode,
) -> Result<(), ConfigError> {
    let value = match mode {
        ImageDisplayMode::Terminal => "terminal",
        ImageDisplayMode::Framebuffer => "framebuffer",
    };
    set_config_values(config_path, &[("player_pairing.image_mode", value.into())])
}

/// convenience wrapper for rathole's player-pairing settings screen:
/// persist [`MediaConfig::transcode_video_enabled`] - takes effect on the
/// next import (already-running/queued jobs aren't cancelled). useful on
/// modest hardware (e.g. a raspberry pi `--player`) whose mpv playback
/// never needs a rendition in the first place (it always plays the
/// original imported file directly) - background transcoding there is
/// pure wasted cpu that can audibly compete with playback.
pub fn set_transcode_video_enabled(config_path: &Path, enabled: bool) -> Result<(), ConfigError> {
    set_config_values(
        config_path,
        &[("media.transcode_video_enabled", enabled.into())],
    )
}

/// helper to set a value at a dot-separated path, creating intermediate tables as needed
fn set_nested_value(
    doc: &mut DocumentMut,
    key_path: &str,
    val: toml_edit::Value,
) -> Result<(), ConfigError> {
    let parts: Vec<&str> = key_path.split('.').collect();
    if parts.is_empty() {
        return Err(ConfigError::InvalidValue("empty key path".to_string()));
    }

    // navigate/create intermediate tables
    let mut current: &mut toml_edit::Item = doc.as_item_mut();
    for (i, part) in parts.iter().enumerate() {
        let is_last = i == parts.len() - 1;

        if is_last {
            // set the final value
            match current {
                toml_edit::Item::Table(t) => {
                    t[*part] = toml_edit::Item::Value(val);
                    return Ok(());
                }
                _ => {
                    return Err(ConfigError::InvalidValue(format!(
                        "cannot set '{}': parent is not a table",
                        key_path
                    )));
                }
            }
        } else {
            // navigate or create intermediate table
            match current {
                toml_edit::Item::Table(t) => {
                    if !t.contains_key(part) {
                        t[*part] = toml_edit::Item::Table(toml_edit::Table::new());
                    }
                    current = &mut t[*part];
                }
                toml_edit::Item::None => {
                    // this shouldn't happen for a parsed doc, but handle it
                    return Err(ConfigError::InvalidValue(format!(
                        "cannot navigate '{}': path segment is None",
                        key_path
                    )));
                }
                _ => {
                    return Err(ConfigError::InvalidValue(format!(
                        "cannot navigate '{}': '{}' is not a table",
                        key_path, part
                    )));
                }
            }
        }
    }

    Ok(())
}

/// ensure server image is stored as a media blob and update config
///
/// reads the image at server.image_path from the config, creates a media blob
/// (or finds existing by blake3), and updates the config file with the blob_id.
///
/// # arguments
/// * `config_path` - path to the freqhole-config.toml
///
/// # returns
/// the blob_id of the server image
pub async fn ensure_server_image_blob(config_path: &Path) -> Result<String, ConfigError> {
    use crate::blob_data::generate_sized_thumbnails;
    use crate::media_blobz::{create_media_blob, BlobType, CreateMediaBlobRequest};
    use crate::Bytes;

    // load config to get image_path and data_dir
    let config = GrimoireConfig::load(config_path)?;

    let server_config = config.server.as_ref().ok_or_else(|| {
        ConfigError::InvalidValue("server section required to update server image".to_string())
    })?;

    let image_path = server_config.image_path.as_ref().ok_or_else(|| {
        ConfigError::InvalidValue("server.image_path required to create image blob".to_string())
    })?;

    // resolve image path (relative to data_dir or absolute)
    let full_path = if image_path.is_absolute() {
        image_path.to_path_buf()
    } else {
        config.data_dir.join(image_path)
    };

    // read image file
    let data = std::fs::read(&full_path).map_err(|e| ConfigError::FileNotFound {
        path: full_path.display().to_string(),
        error: e.to_string(),
    })?;

    // compute blake3 - the real content identity
    let blake3_hash = crate::blobz::compute_blake3_from_bytes(&data);

    // get mime type
    let mime = mime_guess::from_path(&full_path)
        .first()
        .map(|m| m.to_string())
        .unwrap_or_else(|| "image/png".to_string());

    let filename = full_path
        .file_name()
        .and_then(|n: &std::ffi::OsStr| n.to_str())
        .unwrap_or("server-image")
        .to_string();

    // create media blob (idempotent - returns existing if same blake3)
    let request = CreateMediaBlobRequest {
        size: Some(data.len() as i64),
        mime: Some(mime),
        source_client_id: None,
        local_path: None,
        filename: Some(filename),
        parent_blob_id: None,
        blob_type: Some(BlobType::Original),
        metadata: serde_json::json!({}),
        created_by: None,
        data: Some(Bytes::from(data)),
        width: None,
        height: None,
        blake3: Some(blake3_hash),
        delete_duplicate_local_path: false,
    };

    let blob = create_media_blob(request)
        .await
        .map_err(|e| ConfigError::InvalidValue(format!("failed to create media blob: {}", e)))?;

    // generate thumbnails for the server image
    let thumb_result = generate_sized_thumbnails(&blob.id, None).await;
    if !thumb_result.success {
        tracing::warn!(
            "failed to generate thumbnails for server image: {}",
            thumb_result.message
        );
    }

    // update config with blob_id
    set_config_values(
        config_path,
        &[("server.image_blob_id", blob.id.clone().into())],
    )?;

    Ok(blob.id)
}

// ============================================================================
// config upgrade / migration
// ============================================================================

/// get the binary version (from Cargo.toml at compile time)
pub fn get_binary_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

/// how many timestamped config backups (`<stem>.toml.bak.*`) to keep -
/// shared by both grimoire's own `freqhole-config.toml` and charnel's
/// `charnel-config.toml` (see `upgrade_app_config` in
/// `client/charnel/src-tauri/src/app_config.rs`), which both call
/// `prune_config_backups` right after writing a fresh backup. an upgrade
/// (and therefore a backup) happens at most once per version, but a dev
/// workflow that keeps bumping/rolling back a pre-release version (see
/// the version-compare doc comment on `is_newer`) can otherwise pile up
/// backups indefinitely.
pub const CONFIG_BACKUP_KEEP_COUNT: usize = 10;

/// delete all but the `keep` most-recently-modified `<stem>.toml.bak.*`
/// files sitting alongside `config_path` (its own directory, matched by
/// filename prefix - works for any config file, not just
/// `freqhole-config.toml`, since charnel's `charnel-config.toml` backups
/// use the identical naming scheme). sorts by file mtime, not by parsing
/// the timestamp suffix, since the two backup creators use different
/// timestamp formats (grimoire: `YYYYMMDD_HHMMSS`, charnel: raw unix
/// seconds) - mtime is the one thing both agree on. best-effort: a
/// stat/delete failure on one file is logged and skipped, not fatal to
/// the rest (this runs as a side effect of a successful upgrade, which
/// must not be undone by a cleanup failure).
pub fn prune_config_backups(config_path: &Path, keep: usize) -> usize {
    let dir = match config_path.parent() {
        Some(d) => d,
        None => return 0,
    };
    let stem = match config_path.file_stem().and_then(|s| s.to_str()) {
        Some(s) => s,
        None => return 0,
    };
    let prefix = format!("{stem}.toml.bak.");

    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) => {
            tracing::warn!(
                "prune_config_backups: failed to read {}: {}",
                dir.display(),
                e
            );
            return 0;
        }
    };

    let mut backups: Vec<(PathBuf, std::time::SystemTime)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !name.starts_with(&prefix) {
            continue;
        }
        let modified = match entry.metadata().and_then(|m| m.modified()) {
            Ok(m) => m,
            Err(e) => {
                tracing::warn!(
                    "prune_config_backups: failed to stat {}: {}",
                    path.display(),
                    e
                );
                continue;
            }
        };
        backups.push((path, modified));
    }

    if backups.len() <= keep {
        return 0;
    }

    // newest first, so the tail (everything after `keep`) is what gets removed
    backups.sort_by_key(|(_, modified)| std::cmp::Reverse(*modified));
    let mut deleted = 0;
    for (path, _) in backups.into_iter().skip(keep) {
        match std::fs::remove_file(&path) {
            Ok(()) => deleted += 1,
            Err(e) => tracing::warn!(
                "prune_config_backups: failed to delete {}: {}",
                path.display(),
                e
            ),
        }
    }
    deleted
}

/// result of a config upgrade operation
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConfigUpgradeResult {
    /// path to the backup copy of the original config
    pub backup_path: PathBuf,
    /// old version from user's config
    pub old_version: String,
    /// new version written to upgraded config
    pub new_version: String,
}

/// check if config needs upgrade (version mismatch)
///
/// returns true if server.version in config differs from binary version
pub fn config_needs_upgrade(config_path: &Path) -> Result<bool, ConfigError> {
    let content = std::fs::read_to_string(config_path).map_err(|e| ConfigError::FileNotFound {
        path: config_path.display().to_string(),
        error: e.to_string(),
    })?;

    let doc = content
        .parse::<DocumentMut>()
        .map_err(|e| ConfigError::ParseError(format!("failed to parse config: {}", e)))?;

    let config_version = doc
        .get("server")
        .and_then(|s| s.get("version"))
        .and_then(|v| v.as_str())
        .unwrap_or("0.0.0");

    Ok(config_version != get_binary_version())
}

/// upgrade config by merging user values into fresh template
///
/// 1. creates backup of original config
/// 2. parses user config to extract values
/// 3. merges values into fresh template (preserves template comments)
/// 4. writes upgraded config
///
/// keys that exist in user config but not in template are silently dropped.
/// server.version is always set to binary version (not migrated from user config).
pub fn upgrade_config(config_path: &Path) -> Result<ConfigUpgradeResult, ConfigError> {
    let _locks = crate::storage_migration::lock_config_upgrade(config_path)
        .map_err(|error| ConfigError::StorageMigration(format!("{error:#}")))?;
    // read user's current config
    let user_content =
        std::fs::read_to_string(config_path).map_err(|e| ConfigError::FileNotFound {
            path: config_path.display().to_string(),
            error: e.to_string(),
        })?;

    // parse user config to get current version
    let user_doc = user_content
        .parse::<DocumentMut>()
        .map_err(|e| ConfigError::ParseError(format!("failed to parse user config: {}", e)))?;

    let old_version = user_doc
        .get("server")
        .and_then(|s| s.get("version"))
        .and_then(|v| v.as_str())
        .unwrap_or("0.0.0")
        .to_string();

    // parse user config as toml::Value for easy traversal
    let user_values: toml::Value = toml::from_str(&user_content)
        .map_err(|e| ConfigError::ParseError(format!("failed to parse user config: {}", e)))?;

    // parse fresh template (preserves comments)
    let mut template_doc = CONFIG_TEMPLATE
        .parse::<DocumentMut>()
        .expect("embedded config template should be valid TOML");

    // merge user values into template
    if let toml::Value::Table(user_table) = user_values {
        merge_values_into_doc(&mut template_doc, &user_table, "");
    }

    // one-time fix for a known-stale auto-generated default (video
    // transcode args missing `-pix_fmt yuv420p` - see its own doc comment)
    // - must run AFTER the merge above, which otherwise carries the
    // user's stale value straight over the template's corrected one.
    fix_stale_video_transcode_args(&mut template_doc, &old_version);

    // one-time fallback to bundled ffmpeg/ffprobe for installs upgrading
    // from before mac builds bundled their own - see its own doc comment.
    maybe_fallback_to_bundled_ffmpeg(&mut template_doc, &old_version);

    // one-time fix for installs whose fetch_video.output_dir never got
    // set by setup - see its own doc comment.
    fix_missing_fetch_video_output_dir(&mut template_doc, &old_version);

    // always set server.version from binary (don't keep user's old version)
    if let Some(server) = template_doc.get_mut("server") {
        if let Some(server_table) = server.as_table_mut() {
            server_table["version"] = value(get_binary_version());
        }
    }

    // create backup with timestamp
    let now = time::OffsetDateTime::now_utc();
    let timestamp = format!(
        "{:04}{:02}{:02}_{:02}{:02}{:02}",
        now.year(),
        now.month() as u8,
        now.day(),
        now.hour(),
        now.minute(),
        now.second()
    );
    let backup_path = config_path.with_extension(format!("toml.bak.{}", timestamp));
    std::fs::copy(config_path, &backup_path)
        .map_err(|e| ConfigError::CreateFailed(format!("failed to create backup: {}", e)))?;
    prune_config_backups(config_path, CONFIG_BACKUP_KEEP_COUNT);

    // write upgraded config
    std::fs::write(config_path, template_doc.to_string()).map_err(|e| {
        ConfigError::CreateFailed(format!("failed to write upgraded config: {}", e))
    })?;

    Ok(ConfigUpgradeResult {
        backup_path,
        old_version,
        new_version: get_binary_version().to_string(),
    })
}

/// recursively merge user values into template document
///
/// walks the user's toml::Table and for each key that exists in the template,
/// sets the user's value. nested tables are handled recursively.
fn merge_values_into_doc(
    doc: &mut DocumentMut,
    user_table: &toml::map::Map<String, toml::Value>,
    path_prefix: &str,
) {
    for (key, user_value) in user_table {
        let full_path = if path_prefix.is_empty() {
            key.clone()
        } else {
            format!("{}.{}", path_prefix, key)
        };

        // skip server.version - always set from binary
        if full_path == "server.version" {
            continue;
        }

        if matches!(
            full_path.as_str(),
            "server.fetch_music.output_dir" | "server.fetch_video.output_dir"
        ) && user_value.as_str() == Some(LEGACY_FETCH_OUTPUT_DIR_PLACEHOLDER)
        {
            continue;
        }

        match user_value {
            toml::Value::Table(nested_table) => {
                // check if this table exists in template
                let template_has_table = get_item_at_path(doc, &full_path)
                    .map(|item| item.is_table() || item.is_inline_table())
                    .unwrap_or(false);

                if template_has_table {
                    // recurse into nested table
                    merge_values_into_doc(doc, nested_table, &full_path);
                }
                // if template doesn't have this table, skip it (deprecated section)
            }
            _ => {
                // check if key exists in template before setting
                if get_item_at_path(doc, &full_path).is_some() {
                    let toml_edit_value = toml_value_to_edit_value(user_value);
                    let _ = set_nested_value(doc, &full_path, toml_edit_value);
                }
                // if key doesn't exist in template, skip it (deprecated key)
            }
        }
    }
}

/// get item at dot-separated path in document
fn get_item_at_path<'a>(doc: &'a DocumentMut, path: &str) -> Option<&'a toml_edit::Item> {
    let parts: Vec<&str> = path.split('.').collect();
    let mut current: &toml_edit::Item = doc.as_item();

    for part in parts {
        match current {
            toml_edit::Item::Table(t) => {
                current = t.get(part)?;
            }
            _ => return None,
        }
    }

    Some(current)
}

/// pre-0.3.10 auto-generated default transcode args - lacked `-pix_fmt
/// yuv420p`, which silently produced "H.264 High 10" output for any
/// 10-bit source (common HEVC/HDR rips) instead of standard 8-bit H.264 -
/// a technically valid h264 stream (passes every check this job does)
/// that no browser decoder actually accepts. confirmed live via `ffprobe`
/// on a generated rendition that still wouldn't play. nobody is known to
/// have hand-customized this specific default, so a one-time fix on
/// upgrade corrects it in place - see `fix_stale_video_transcode_args`.
const STALE_VIDEO_TRANSCODE_ARGS_PRE_0_3_10: &str = "-i {input} -map 0:v:0 -map 0:a:0? -c:v libx264 -preset veryfast -crf 23 -c:a aac -b:a 192k -movflags +faststart -f mp4 -y {output}";

/// stock default from 0.3.10 through 0.3.21 - `STALE_VIDEO_TRANSCODE_ARGS_PRE_0_3_10`
/// plus `-pix_fmt yuv420p`. lacks the regular keyframes radio needs to
/// stream-copy a rendition; see `fix_stale_video_transcode_args`.
const VIDEO_TRANSCODE_ARGS_0_3_10_TO_0_3_21: &str = "-i {input} -map 0:v:0 -map 0:a:0? -c:v libx264 -preset veryfast -crf 23 -pix_fmt yuv420p -c:a aac -b:a 192k -movflags +faststart -f mp4 -y {output}";

/// last version whose stock rendition args were `VIDEO_TRANSCODE_ARGS_0_3_10_TO_0_3_21`.
const LAST_VERSION_WITHOUT_RENDITION_KEYFRAMES: (u32, u32, u32) = (0, 3, 21);

/// current stock rendition args - see `default_video_transcode_renditions`.
/// tuned for streaming so radio can copy renditions as-is (see
/// `radio::source_probe`): main profile, quality-based encode with a 4000k
/// ceiling (only trims spikes), long edge shrunk to 1920 when bigger (never
/// upscaled, works for portrait too, keeps dimensions even), and a
/// keyframe at least every 3s.
const CURRENT_VIDEO_TRANSCODE_ARGS: &str = "-i {input} -map 0:v:0 -map 0:a:0? -c:v libx264 -preset veryfast -profile:v main -crf 23 -maxrate 4000k -bufsize 8000k -vf \"scale='min(iw,1920)':'min(ih,1920)':force_original_aspect_ratio=decrease:force_divisible_by=2\" -pix_fmt yuv420p -force_key_frames expr:gte(t,n_forced*3) -c:a aac -b:a 192k -movflags +faststart -f mp4 -y {output}";

/// parse "x.y.z" into a comparable tuple - unparseable components fall
/// back to 0, matching `config_needs_upgrade`'s own "0.0.0" fallback for a
/// config with no recorded version at all (so a never-versioned config is
/// correctly treated as "very old" here too).
fn parse_version_tuple(v: &str) -> (u32, u32, u32) {
    let mut parts = v.split('.').map(|p| p.parse::<u32>().unwrap_or(0));
    (
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
    )
}

/// one-time repairs of the "compatible" rendition's stock `args` on
/// upgrade, each gated on the version that shipped it and only ever
/// replacing an exact match of the old stock string - never a genuinely
/// hand-edited value:
/// - `STALE_VIDEO_TRANSCODE_ARGS_PRE_0_3_10` (0.3.9 or earlier): missing
///   `-pix_fmt yuv420p` (see its own doc comment).
/// - `VIDEO_TRANSCODE_ARGS_0_3_10_TO_0_3_21` (0.3.21 or earlier): missing
///   the regular keyframes radio needs to stream-copy a rendition.
///
/// both land on `CURRENT_VIDEO_TRANSCODE_ARGS`.
fn fix_stale_video_transcode_args(doc: &mut DocumentMut, old_version: &str) {
    let old = parse_version_tuple(old_version);
    let replacement_for = |args: Option<&str>| -> Option<&'static str> {
        let args = args?;
        let is_stale = (old <= (0, 3, 9) && args == STALE_VIDEO_TRANSCODE_ARGS_PRE_0_3_10)
            || (old <= LAST_VERSION_WITHOUT_RENDITION_KEYFRAMES
                && args == VIDEO_TRANSCODE_ARGS_0_3_10_TO_0_3_21);
        is_stale.then_some(CURRENT_VIDEO_TRANSCODE_ARGS)
    };
    let Some(item) = doc
        .get_mut("media")
        .and_then(|m| m.as_table_mut())
        .and_then(|t| t.get_mut("video_transcode_renditions"))
    else {
        return;
    };
    match item {
        // `[[media.video_transcode_renditions]]` block-array style (the
        // shipped template's own syntax).
        toml_edit::Item::ArrayOfTables(aot) => {
            for table in aot.iter_mut() {
                if table.get("label").and_then(|v| v.as_str()) != Some("compatible") {
                    continue;
                }
                if let Some(new_args) = replacement_for(table.get("args").and_then(|v| v.as_str()))
                {
                    table.insert("args", value(new_args));
                }
            }
        }
        // `video_transcode_renditions = [{ ... }]` inline-array style (how
        // a real generated user config - and the merge step above when
        // the user config had this key at all - actually writes it).
        toml_edit::Item::Value(toml_edit::Value::Array(arr)) => {
            for entry in arr.iter_mut() {
                let toml_edit::Value::InlineTable(it) = entry else {
                    continue;
                };
                if it.get("label").and_then(|v| v.as_str()) != Some("compatible") {
                    continue;
                }
                if let Some(new_args) = replacement_for(it.get("args").and_then(|v| v.as_str())) {
                    it.insert("args", toml_edit::Value::from(new_args));
                }
            }
        }
        _ => {}
    }
}

/// last version shipped before `fetch_video.output_dir` was reliably set
/// alongside `fetch_music.output_dir` by setup - installs from this
/// version or older can have `fetch_video.enabled = true` with an empty
/// `output_dir` (the "enable fetching" setup step only ever wrote
/// `fetch_music`'s directory back then). see `fix_missing_fetch_video_output_dir`.
const LAST_VERSION_PREDATING_SHARED_FETCH_DIR: &str = "0.3.12";

/// one-time migration: when upgrading from `LAST_VERSION_PREDATING_SHARED_FETCH_DIR`
/// or older, and `server.fetch_video.enabled` is true but its `output_dir`
/// is missing/blank, fill it in from `server.fetch_music.output_dir` (the
/// two deliberately share one directory - see `SetupView.tsx`'s
/// `fetchMusicDir` comment and `update_fetch_music_dir`'s doc comment).
/// never touches an already-set `fetch_video.output_dir`, even one the
/// user deliberately pointed elsewhere - "missing/blank" here specifically
/// means "this key never got a real value in the first place", the exact
/// state setup used to leave it in.
fn fix_missing_fetch_video_output_dir(doc: &mut DocumentMut, old_version: &str) {
    if parse_version_tuple(old_version)
        > parse_version_tuple(LAST_VERSION_PREDATING_SHARED_FETCH_DIR)
    {
        return;
    }
    let fetch_video_enabled = doc
        .get("server")
        .and_then(|s| s.get("fetch_video"))
        .and_then(|f| f.get("enabled"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if !fetch_video_enabled {
        return;
    }
    let fetch_video_output_dir = doc
        .get("server")
        .and_then(|s| s.get("fetch_video"))
        .and_then(|f| f.get("output_dir"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if !fetch_video_output_dir.trim().is_empty() {
        return;
    }
    let fetch_music_output_dir = doc
        .get("server")
        .and_then(|s| s.get("fetch_music"))
        .and_then(|f| f.get("output_dir"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if fetch_music_output_dir.trim().is_empty() {
        return;
    }
    if let Some(fetch_video) = doc
        .get_mut("server")
        .and_then(|s| s.as_table_mut())
        .and_then(|t| t.get_mut("fetch_video"))
        .and_then(|f| f.as_table_mut())
    {
        fetch_video["output_dir"] = value(fetch_music_output_dir);
    }
}

/// last version shipped before mac/windows builds bundled their own
/// ffmpeg/ffprobe (introduced this same release - see
/// `set_bundled_ffmpeg_resolver`). anyone upgrading FROM this version or
/// older gets a one-time check (see `maybe_fallback_to_bundled_ffmpeg`):
/// if their current `ffmpeg_path`/`ffprobe_path` don't actually work, and
/// the bundled pair does, fall back to "auto" (empty path) so
/// `resolve_media_paths` picks up the bundled binaries from here on
/// instead of leaving them stranded on a broken/missing install.
const LAST_VERSION_PREDATING_BUNDLED_FFMPEG: &str = "0.3.11";

/// one-time migration: on mac/windows (the only platforms that can ever
/// have a resolver registered - see `set_bundled_ffmpeg_resolver`), when
/// upgrading from `LAST_VERSION_PREDATING_BUNDLED_FFMPEG` or older, smoke
/// test the config's current effective ffmpeg+ffprobe (a real encode +
/// probe, not just "the file exists" - see `smoke_test_ffmpeg`'s own doc
/// comment for why); if that fails and the bundled pair smoke-tests clean,
/// reset both paths to "" (auto). an already-working explicit ffmpeg/
/// ffprobe is never disturbed - this only rescues installs that were
/// previously stuck with a broken or missing ffmpeg.
fn maybe_fallback_to_bundled_ffmpeg(doc: &mut DocumentMut, old_version: &str) {
    if !cfg!(any(target_os = "macos", target_os = "windows")) {
        return;
    }
    if parse_version_tuple(old_version) > parse_version_tuple(LAST_VERSION_PREDATING_BUNDLED_FFMPEG)
    {
        return;
    }
    let Some((Some(bundled_ffmpeg), Some(bundled_ffprobe))) =
        BUNDLED_FFMPEG_RESOLVER.get().map(|f| f())
    else {
        return; // nothing bundled here (cli/server/rathole never register a resolver)
    };
    if !crate::setup::smoke_test_ffmpeg(&bundled_ffmpeg, &bundled_ffprobe) {
        return; // bundled binaries don't actually work on this machine either
    }

    let Some(media) = doc.get_mut("media").and_then(|m| m.as_table_mut()) else {
        return;
    };
    let current_ffmpeg = media
        .get("ffmpeg_path")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("ffmpeg"));
    let current_ffprobe = media
        .get("ffprobe_path")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("ffprobe"));
    if crate::setup::smoke_test_ffmpeg(&current_ffmpeg, &current_ffprobe) {
        return; // user's current ffmpeg+ffprobe already work - leave them alone
    }

    media.insert("ffmpeg_path", value(""));
    media.insert("ffprobe_path", value(""));
}

/// convert toml::Value to toml_edit::Value
fn toml_value_to_edit_value(v: &toml::Value) -> toml_edit::Value {
    match v {
        toml::Value::String(s) => toml_edit::Value::from(s.as_str()),
        toml::Value::Integer(i) => toml_edit::Value::from(*i),
        toml::Value::Float(f) => toml_edit::Value::from(*f),
        toml::Value::Boolean(b) => toml_edit::Value::from(*b),
        toml::Value::Datetime(dt) => {
            // format datetime back to string and parse as toml_edit datetime
            let dt_str = dt.to_string();
            dt_str
                .parse()
                .unwrap_or_else(|_| toml_edit::Value::from(dt_str))
        }
        toml::Value::Array(arr) => {
            let mut edit_arr = toml_edit::Array::new();
            for item in arr {
                edit_arr.push(toml_value_to_edit_value(item));
            }
            toml_edit::Value::Array(edit_arr)
        }
        toml::Value::Table(t) => {
            let mut edit_table = toml_edit::InlineTable::new();
            for (k, val) in t {
                edit_table.insert(k, toml_value_to_edit_value(val));
            }
            toml_edit::Value::InlineTable(edit_table)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fetch_output_dir_treats_blank_and_legacy_placeholder_as_unset() {
        for value in ["", LEGACY_FETCH_OUTPUT_DIR_PLACEHOLDER] {
            let config: FetchMusicConfig =
                toml::from_str(&format!("enabled = false\noutput_dir = {value:?}\n")).unwrap();
            assert_eq!(config.output_dir, None);
        }

        let config: FetchMusicConfig =
            toml::from_str("enabled = true\noutput_dir = \"/srv/freqhole/fetch\"\n").unwrap();
        assert_eq!(config.output_dir.as_deref(), Some("/srv/freqhole/fetch"));
    }

    #[test]
    fn config_upgrade_drops_legacy_fetch_output_dir_placeholder() {
        let mut doc = CONFIG_TEMPLATE.parse::<DocumentMut>().unwrap();
        let user: toml::Value =
            toml::from_str("[server.fetch_music]\noutput_dir = \"/path/to/fetch/directory\"\n")
                .unwrap();
        merge_values_into_doc(&mut doc, user.as_table().unwrap(), "");

        assert_eq!(
            get_item_at_path(&doc, "server.fetch_music.output_dir").and_then(|item| item.as_str()),
            Some("")
        );
    }

    #[test]
    fn config_upgrade_keeps_player_pairing_and_control_socket_settings() {
        let mut doc = CONFIG_TEMPLATE.parse::<DocumentMut>().unwrap();
        let user: toml::Value = toml::from_str(
            "[player_pairing]\nenabled = true\nimage_mode = \"framebuffer\"\n\n[control_socket]\nenabled = true\n",
        )
        .unwrap();
        merge_values_into_doc(&mut doc, user.as_table().unwrap(), "");

        let merged: toml::Value = toml::from_str(&doc.to_string()).unwrap();
        assert_eq!(merged["player_pairing"]["enabled"].as_bool(), Some(true));
        assert_eq!(
            merged["player_pairing"]["image_mode"].as_str(),
            Some("framebuffer")
        );
        assert_eq!(merged["control_socket"]["enabled"].as_bool(), Some(true));
    }

    #[test]
    fn config_template_declares_every_runtime_toggled_section() {
        // `upgrade_config` drops tables the template doesn't declare, so any
        // section the apps write at runtime has to be in the template.
        let template: toml::Value = toml::from_str(CONFIG_TEMPLATE).unwrap();
        for section in [
            "player_pairing",
            "control_socket",
            "updates",
            "federation",
            "server",
            "media",
        ] {
            assert!(
                template.get(section).and_then(|v| v.as_table()).is_some(),
                "missing [{section}]"
            );
        }
        let parsed: PlayerPairingConfig = template["player_pairing"].clone().try_into().unwrap();
        assert!(!parsed.enabled);
        assert_eq!(parsed.image_mode, ImageDisplayMode::Terminal);
    }

    #[test]
    fn config_upgrade_fixes_stale_video_transcode_args_from_pre_0_3_10() {
        let mut doc = format!(
            "[media]\nvideo_transcode_renditions = [{{ label = \"compatible\", extension = \"mp4\", args = {:?} }}]\n",
            STALE_VIDEO_TRANSCODE_ARGS_PRE_0_3_10
        )
        .parse::<DocumentMut>()
        .unwrap();

        fix_stale_video_transcode_args(&mut doc, "0.3.9");

        assert_eq!(
            get_item_at_path(&doc, "media.video_transcode_renditions")
                .and_then(|item| item.as_value())
                .and_then(|v| v.as_array())
                .and_then(|arr| arr.iter().next())
                .and_then(|v| v.as_inline_table())
                .and_then(|t| t.get("args"))
                .and_then(|v| v.as_str()),
            Some(CURRENT_VIDEO_TRANSCODE_ARGS)
        );
    }

    fn compatible_rendition_args_after_upgrade(stock: &str, old_version: &str) -> String {
        let mut doc = format!(
            "[media]\nvideo_transcode_renditions = [{{ label = \"compatible\", extension = \"mp4\", args = {:?} }}]\n",
            stock
        )
        .parse::<DocumentMut>()
        .unwrap();
        fix_stale_video_transcode_args(&mut doc, old_version);
        get_item_at_path(&doc, "media.video_transcode_renditions")
            .and_then(|item| item.as_value())
            .and_then(|v| v.as_array())
            .and_then(|arr| arr.iter().next())
            .and_then(|v| v.as_inline_table())
            .and_then(|t| t.get("args"))
            .and_then(|v| v.as_str())
            .unwrap()
            .to_string()
    }

    #[test]
    fn config_upgrade_adds_rendition_keyframes_to_the_0_3_10_stock_args() {
        assert_eq!(
            compatible_rendition_args_after_upgrade(
                VIDEO_TRANSCODE_ARGS_0_3_10_TO_0_3_21,
                "0.3.20"
            ),
            CURRENT_VIDEO_TRANSCODE_ARGS
        );
        assert_eq!(
            compatible_rendition_args_after_upgrade(
                VIDEO_TRANSCODE_ARGS_0_3_10_TO_0_3_21,
                "0.3.21"
            ),
            CURRENT_VIDEO_TRANSCODE_ARGS
        );
        // a config written after the keyframe change that (deliberately)
        // went back to the old string is left alone.
        assert_eq!(
            compatible_rendition_args_after_upgrade(
                VIDEO_TRANSCODE_ARGS_0_3_10_TO_0_3_21,
                "0.3.22"
            ),
            VIDEO_TRANSCODE_ARGS_0_3_10_TO_0_3_21
        );
    }

    #[test]
    fn default_rendition_args_match_the_shipped_template_and_force_keyframes() {
        assert!(CURRENT_VIDEO_TRANSCODE_ARGS.contains("-force_key_frames expr:gte(t,n_forced*3)"));
        assert_eq!(
            default_video_transcode_renditions()[0].args,
            CURRENT_VIDEO_TRANSCODE_ARGS
        );
        let template = CONFIG_TEMPLATE.parse::<DocumentMut>().unwrap();
        let shipped = template["media"]["video_transcode_renditions"]
            .as_array_of_tables()
            .and_then(|aot| {
                aot.iter()
                    .find(|t| t.get("label").and_then(|v| v.as_str()) == Some("compatible"))
            })
            .and_then(|t| t.get("args").and_then(|v| v.as_str()).map(str::to_string));
        assert_eq!(
            shipped.as_deref(),
            Some(CURRENT_VIDEO_TRANSCODE_ARGS),
            "assets/config/freqhole-config.toml's compatible rendition args drifted from the code default"
        );
        // must split into argv the way the transcode runner does, with the
        // scale filter (and its quoted commas) kept as one argument.
        let argv = shell_words::split(CURRENT_VIDEO_TRANSCODE_ARGS).unwrap();
        let vf = argv.iter().position(|a| a == "-vf").unwrap();
        assert_eq!(
            argv[vf + 1],
            "scale='min(iw,1920)':'min(ih,1920)':force_original_aspect_ratio=decrease:force_divisible_by=2"
        );
    }

    /// end-to-end: a 4K source run through the stock rendition args comes
    /// out 1080p and passes radio's copy check, so radio never has to
    /// re-encode a rendition live.
    #[tokio::test]
    #[ignore = "requires ffmpeg and ffprobe on PATH"]
    async fn stock_rendition_of_a_4k_source_is_radio_copyable() {
        crate::config::init_config_for_tests();
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src.mp4");
        let out = dir.path().join("out.mp4");
        let status = std::process::Command::new("ffmpeg")
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=3840x2160:rate=24:duration=8",
            ])
            .args([
                "-f",
                "lavfi",
                "-i",
                "sine=duration=8",
                "-c:v",
                "libx264",
                "-preset",
            ])
            .args(["ultrafast", "-c:a", "aac", "-shortest", "-y"])
            .arg(&src)
            .status()
            .unwrap();
        assert!(status.success());
        let argv: Vec<String> = shell_words::split(CURRENT_VIDEO_TRANSCODE_ARGS)
            .unwrap()
            .into_iter()
            .map(|a| {
                a.replace("{input}", src.to_str().unwrap())
                    .replace("{output}", out.to_str().unwrap())
            })
            .collect();
        let status = std::process::Command::new("ffmpeg")
            .args(["-v", "error"])
            .args(&argv)
            .status()
            .unwrap();
        assert!(status.success());
        assert_eq!(
            crate::radio::source_probe::probe_copy_verdict(out.to_str().unwrap()).await,
            crate::radio::source_probe::CopyVerdict::Copy
        );
    }

    #[test]
    fn config_upgrade_leaves_video_transcode_args_alone_once_past_0_3_9() {
        let mut doc = format!(
            "[media]\nvideo_transcode_renditions = [{{ label = \"compatible\", extension = \"mp4\", args = {:?} }}]\n",
            STALE_VIDEO_TRANSCODE_ARGS_PRE_0_3_10
        )
        .parse::<DocumentMut>()
        .unwrap();

        // already on 0.3.10+ - a later upgrade must never re-touch this,
        // even if (hypothetically) it still matched the old string.
        fix_stale_video_transcode_args(&mut doc, "0.3.10");

        assert_eq!(
            get_item_at_path(&doc, "media.video_transcode_renditions")
                .and_then(|item| item.as_value())
                .and_then(|v| v.as_array())
                .and_then(|arr| arr.iter().next())
                .and_then(|v| v.as_inline_table())
                .and_then(|t| t.get("args"))
                .and_then(|v| v.as_str()),
            Some(STALE_VIDEO_TRANSCODE_ARGS_PRE_0_3_10)
        );
    }

    #[test]
    fn config_upgrade_never_touches_a_genuinely_customized_video_transcode_args() {
        let mut doc = "[media]\nvideo_transcode_renditions = [{ label = \"compatible\", extension = \"mp4\", args = \"-i {input} -c:v copy -c:a copy -y {output}\" }]\n"
            .parse::<DocumentMut>()
            .unwrap();

        // old enough to qualify, but the value itself isn't the known
        // stale default - must be left exactly as the user wrote it.
        fix_stale_video_transcode_args(&mut doc, "0.3.5");

        assert_eq!(
            get_item_at_path(&doc, "media.video_transcode_renditions")
                .and_then(|item| item.as_value())
                .and_then(|v| v.as_array())
                .and_then(|arr| arr.iter().next())
                .and_then(|v| v.as_inline_table())
                .and_then(|t| t.get("args"))
                .and_then(|v| v.as_str()),
            Some("-i {input} -c:v copy -c:a copy -y {output}")
        );
    }

    #[test]
    fn fetch_video_output_dir_filled_from_fetch_music_when_enabled_and_blank() {
        let mut doc =
            "[server.fetch_music]\noutput_dir = \"/data/fetch\"\n[server.fetch_video]\nenabled = true\noutput_dir = \"\"\n"
                .parse::<DocumentMut>()
                .unwrap();

        fix_missing_fetch_video_output_dir(&mut doc, "0.3.12");

        assert_eq!(
            get_item_at_path(&doc, "server.fetch_video.output_dir").and_then(|v| v.as_str()),
            Some("/data/fetch")
        );
    }

    #[test]
    fn fetch_video_output_dir_left_alone_once_past_the_gate_version() {
        let mut doc =
            "[server.fetch_music]\noutput_dir = \"/data/fetch\"\n[server.fetch_video]\nenabled = true\noutput_dir = \"\"\n"
                .parse::<DocumentMut>()
                .unwrap();

        fix_missing_fetch_video_output_dir(&mut doc, "0.3.13");

        assert_eq!(
            get_item_at_path(&doc, "server.fetch_video.output_dir").and_then(|v| v.as_str()),
            Some("")
        );
    }

    #[test]
    fn fetch_video_output_dir_never_overwritten_once_already_set() {
        let mut doc =
            "[server.fetch_music]\noutput_dir = \"/data/fetch\"\n[server.fetch_video]\nenabled = true\noutput_dir = \"/elsewhere/videos\"\n"
                .parse::<DocumentMut>()
                .unwrap();

        fix_missing_fetch_video_output_dir(&mut doc, "0.3.12");

        assert_eq!(
            get_item_at_path(&doc, "server.fetch_video.output_dir").and_then(|v| v.as_str()),
            Some("/elsewhere/videos")
        );
    }

    #[test]
    fn fetch_video_output_dir_untouched_when_fetch_video_disabled() {
        let mut doc =
            "[server.fetch_music]\noutput_dir = \"/data/fetch\"\n[server.fetch_video]\nenabled = false\noutput_dir = \"\"\n"
                .parse::<DocumentMut>()
                .unwrap();

        fix_missing_fetch_video_output_dir(&mut doc, "0.3.12");

        assert_eq!(
            get_item_at_path(&doc, "server.fetch_video.output_dir").and_then(|v| v.as_str()),
            Some("")
        );
    }

    #[test]
    fn ffmpeg_fallback_noop_once_past_the_gate_version() {
        let mut doc =
            "[media]\nffmpeg_path = \"/broken/ffmpeg\"\nffprobe_path = \"/broken/ffprobe\"\n"
                .parse::<DocumentMut>()
                .unwrap();

        // too new to need the fallback at all - must not touch the doc,
        // regardless of whether a resolver is registered or paths work.
        maybe_fallback_to_bundled_ffmpeg(&mut doc, "0.3.12");

        assert_eq!(
            get_item_at_path(&doc, "media.ffmpeg_path").and_then(|v| v.as_str()),
            Some("/broken/ffmpeg")
        );
        assert_eq!(
            get_item_at_path(&doc, "media.ffprobe_path").and_then(|v| v.as_str()),
            Some("/broken/ffprobe")
        );
    }

    #[test]
    fn ffmpeg_fallback_noop_without_a_registered_resolver() {
        let mut doc =
            "[media]\nffmpeg_path = \"/broken/ffmpeg\"\nffprobe_path = \"/broken/ffprobe\"\n"
                .parse::<DocumentMut>()
                .unwrap();

        // old enough to qualify, but nothing's bundled here (mirrors
        // cli/server/rathole, which never call set_bundled_ffmpeg_resolver)
        // - must leave the doc untouched rather than guessing at a path.
        maybe_fallback_to_bundled_ffmpeg(&mut doc, "0.3.0");

        assert_eq!(
            get_item_at_path(&doc, "media.ffmpeg_path").and_then(|v| v.as_str()),
            Some("/broken/ffmpeg")
        );
        assert_eq!(
            get_item_at_path(&doc, "media.ffprobe_path").and_then(|v| v.as_str()),
            Some("/broken/ffprobe")
        );
    }

    #[test]
    fn test_config_helper_methods() {
        let config = GrimoireConfig {
            data_dir: PathBuf::from("/data"),
            database: DatabaseConfig {
                filename: "test.db".to_string(),
                max_connections: default_max_connections(),
                acquire_timeout_seconds: default_acquire_timeout_seconds(),
                idle_timeout_seconds: default_idle_timeout_seconds(),
                reliquary_db_path: None,
            },
            media: MediaConfig {
                max_fs_file_size: 1000,
                supported_audio_formats: vec!["mp3".to_string()],
                ffmpeg_path: "ffmpeg".to_string(),
                ffprobe_path: None,
                mpv_path: default_mpv_path(),
                ffprobe_duration_args: default_ffprobe_duration_args(),
                ffprobe_properties_args: default_ffprobe_properties_args(),
                extract_album_art_args: "--whatever".to_string(),
                generate_waveform_args: "--whatever".to_string(),
                generate_scan_duplicate_report: false,
                skip_duplicates: true,
                thumbnail_sizes: vec![50, 200],
                thumbnail_on_demand_enabled: false,
                supported_video_formats: default_supported_video_formats(),
                ffprobe_video_properties_args: default_ffprobe_video_properties_args(),
                extract_video_poster_args: default_extract_video_poster_args(),
                transcode_video_enabled: true,
                video_transcode_renditions: default_video_transcode_renditions(),
            },
            musicbrainz: MusicBrainzConfig::default(),
            lastfm: LastFmConfig::default(),
            audiodb: AudioDbConfig::default(),
            logging: LoggingConfig {
                level: "info".to_string(),
                log_file: "freqhole.log".to_string(),
                max_lines: default_log_max_lines(),
            },
            server: None,
            federation: None,
            radio: None,
            client: None,
            jobs: JobsConfig::default(),
            player_pairing: PlayerPairingConfig::default(),
            control_socket: ControlSocketConfig::default(),
            updates: UpdatesConfig::default(),
            backup: BackupConfig::default(),
            loaded_from: None,
        };

        assert_eq!(config.database_path(), PathBuf::from("/data/test.db"));
        assert_eq!(config.temp_dir(), PathBuf::from("/data/tmp"));
        assert_eq!(config.wordlist_path(), PathBuf::from("/data/wordlist.txt"));
    }

    #[test]
    fn test_config_validation_invalid_log_level() {
        let config = GrimoireConfig {
            data_dir: PathBuf::from("/data"),
            database: DatabaseConfig {
                filename: "test.db".to_string(),
                max_connections: default_max_connections(),
                acquire_timeout_seconds: default_acquire_timeout_seconds(),
                idle_timeout_seconds: default_idle_timeout_seconds(),
                reliquary_db_path: None,
            },
            media: MediaConfig {
                max_fs_file_size: 1000,
                supported_audio_formats: vec![],
                ffmpeg_path: "ffmpeg".to_string(),
                ffprobe_path: None,
                mpv_path: default_mpv_path(),
                ffprobe_duration_args: default_ffprobe_duration_args(),
                ffprobe_properties_args: default_ffprobe_properties_args(),
                extract_album_art_args: "--whatever".to_string(),
                generate_waveform_args: "--whatever".to_string(),
                generate_scan_duplicate_report: false,
                skip_duplicates: true,
                thumbnail_sizes: vec![50, 200],
                thumbnail_on_demand_enabled: false,
                supported_video_formats: default_supported_video_formats(),
                ffprobe_video_properties_args: default_ffprobe_video_properties_args(),
                extract_video_poster_args: default_extract_video_poster_args(),
                transcode_video_enabled: true,
                video_transcode_renditions: default_video_transcode_renditions(),
            },
            musicbrainz: MusicBrainzConfig::default(),
            lastfm: LastFmConfig::default(),
            audiodb: AudioDbConfig::default(),
            logging: LoggingConfig {
                level: "invalid".to_string(),
                log_file: "freqhole.log".to_string(),
                max_lines: default_log_max_lines(),
            },
            server: None,
            federation: None,
            radio: None,
            client: None,
            jobs: JobsConfig::default(),
            player_pairing: PlayerPairingConfig::default(),
            control_socket: ControlSocketConfig::default(),
            updates: UpdatesConfig::default(),
            backup: BackupConfig::default(),
            loaded_from: None,
        };

        assert!(config.validate().is_err());
    }

    #[test]
    fn test_config_validation_empty_filename() {
        let config = GrimoireConfig {
            data_dir: PathBuf::from("/data"),
            database: DatabaseConfig {
                filename: "".to_string(),
                max_connections: default_max_connections(),
                acquire_timeout_seconds: default_acquire_timeout_seconds(),
                idle_timeout_seconds: default_idle_timeout_seconds(),
                reliquary_db_path: None,
            },
            media: MediaConfig {
                max_fs_file_size: 1000,
                supported_audio_formats: vec![],
                ffmpeg_path: "ffmpeg".to_string(),
                ffprobe_path: None,
                mpv_path: default_mpv_path(),
                ffprobe_duration_args: default_ffprobe_duration_args(),
                ffprobe_properties_args: default_ffprobe_properties_args(),
                extract_album_art_args: "--whatever".to_string(),
                generate_waveform_args: "--whatever".to_string(),
                generate_scan_duplicate_report: false,
                skip_duplicates: true,
                thumbnail_sizes: vec![50, 200],
                thumbnail_on_demand_enabled: false,
                supported_video_formats: default_supported_video_formats(),
                ffprobe_video_properties_args: default_ffprobe_video_properties_args(),
                extract_video_poster_args: default_extract_video_poster_args(),
                transcode_video_enabled: true,
                video_transcode_renditions: default_video_transcode_renditions(),
            },
            musicbrainz: MusicBrainzConfig::default(),
            lastfm: LastFmConfig::default(),
            audiodb: AudioDbConfig::default(),
            logging: LoggingConfig {
                level: "info".to_string(),
                log_file: "freqhole.log".to_string(),
                max_lines: default_log_max_lines(),
            },
            server: None,
            federation: None,
            radio: None,
            client: None,
            jobs: JobsConfig::default(),
            player_pairing: PlayerPairingConfig::default(),
            control_socket: ControlSocketConfig::default(),
            updates: UpdatesConfig::default(),
            backup: BackupConfig::default(),
            loaded_from: None,
        };

        assert!(config.validate().is_err());
    }

    fn touch_backup(dir: &Path, stem: &str, suffix: &str, age_secs_ago: u64) -> PathBuf {
        let path = dir.join(format!("{stem}.toml.bak.{suffix}"));
        std::fs::write(&path, "test").unwrap();
        let mtime = std::time::SystemTime::now() - std::time::Duration::from_secs(age_secs_ago);
        let file = std::fs::File::open(&path).unwrap();
        file.set_modified(mtime).unwrap();
        path
    }

    #[test]
    fn prune_config_backups_keeps_only_the_newest_n() {
        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("freqhole-config.toml");
        std::fs::write(&config_path, "test").unwrap();

        // 5 backups, oldest to newest (descending age)
        let backups: Vec<PathBuf> = (0..5)
            .map(|i| touch_backup(dir.path(), "freqhole-config", &format!("v{i}"), 10 - i))
            .collect();

        let deleted = prune_config_backups(&config_path, 2);
        assert_eq!(deleted, 3);

        // the 2 newest (last two in the vec, smallest age) survive
        assert!(!backups[0].exists());
        assert!(!backups[1].exists());
        assert!(!backups[2].exists());
        assert!(backups[3].exists());
        assert!(backups[4].exists());
    }

    #[test]
    fn prune_config_backups_no_op_when_at_or_under_the_limit() {
        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("freqhole-config.toml");
        std::fs::write(&config_path, "test").unwrap();
        touch_backup(dir.path(), "freqhole-config", "a", 1);
        touch_backup(dir.path(), "freqhole-config", "b", 2);

        assert_eq!(prune_config_backups(&config_path, 10), 0);
    }

    #[test]
    fn prune_config_backups_ignores_unrelated_files() {
        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("charnel-config.toml");
        std::fs::write(&config_path, "test").unwrap();
        // a different config's backups in the same directory must be untouched
        let other = touch_backup(dir.path(), "freqhole-config", "a", 1);
        touch_backup(dir.path(), "charnel-config", "a", 1);
        touch_backup(dir.path(), "charnel-config", "b", 2);

        assert_eq!(prune_config_backups(&config_path, 1), 1);
        assert!(other.exists(), "unrelated config's backup must survive");
    }
}

/// Response for config validation (CLI output)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConfigValidationResponse {
    pub valid: bool,
    pub config_path: String,
    pub server_name: String,
    pub server_version: String,
    pub data_dir: String,
    pub database_path: String,
}
