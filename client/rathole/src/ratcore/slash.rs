//! `/slash` command parser + dispatcher for the bottom repl line.
//!
//! kept ui- and shell-agnostic: parses raw input into a typed
//! [`SlashAction`], and shells decide how to execute each variant
//! (e.g. tty fires player commands directly via the libmpv handle,
//! web routes through the html-audio runtime when it lands).
//!
//! the parser is permissive: leading/trailing whitespace is
//! stripped, the leading `/` is optional, names are case-insensitive,
//! and unknown commands return `SlashAction::Unknown` rather than an
//! error so the shell can render a friendly hint.

use crate::ratcore::app::Focus;

/// arg to [`SlashAction::ServeStart`]: which subcommand the shell
/// should launch the freqhole binary with.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ServeKindArg {
    /// `freqhole serve` — starts http + p2p per config
    Auto,
    /// `freqhole http` — http only
    Http,
    /// `freqhole p2p` — p2p only
    P2p,
}

/// arg to [`SlashAction::Autostart`]: which combination of serve
/// modes rathole should autostart on next launch. mirrors the
/// `server.enabled` / `federation.enabled` flags in the config file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AutostartMode {
    /// no args — just show the current setting in the repl status.
    Show,
    /// neither http nor p2p autostarts on next launch.
    Off,
    /// http only.
    Http,
    /// p2p only.
    P2p,
    /// both http + p2p.
    Both,
}

/// a typed slash command, ready for the shell to execute. arg
/// payloads are kept as borrowed strings against the original input
/// where possible to avoid extra allocations in the hot path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SlashAction {
    Jobs {
        view: String,
        query: String,
        session_id: Option<String>,
    },
    /// switch to the music view's search mode and (optionally) seed
    /// the query with the given text.
    Search {
        query: Option<String>,
    },
    /// search and immediately play the first result. `/play metal`.
    /// when `query` is `None` and the player has a current track,
    /// resumes playback (sends `PlayerCmd::Play`).
    Play {
        query: Option<String>,
    },
    Pause,
    Stop,
    Next,
    Previous,
    /// absolute seek in seconds (e.g. `/seek 90` or `/seek 1:30`).
    Seek {
        seconds: u64,
    },
    /// set volume by percent (0..=200). `/vol 80`.
    Volume {
        percent: u8,
    },
    /// switch focus to the music view (no query change).
    Music,
    /// switch focus to the video view (browse/detail/edit), optionally
    /// filtered by a search query. mirrors `Music`/`Local` but for the
    /// video domain - fetches via `Transport::query_videos`.
    Videos {
        query: Option<String>,
    },
    /// list video series in the result panel, optionally filtered by a
    /// search query. dispatched via `/series`. read-only (no dedicated
    /// browse view yet - see docs/rathole-video-domain-plan.md).
    Series {
        query: Option<String>,
    },
    /// switch focus to the `--player` cenotaph-compatible pairing view
    /// (qr/pin, connected controllers, settings). starts the
    /// `freqhole-player/1` alpn listener on first use if it isn't
    /// already running.
    Player,
    /// same as `Player`, but opens directly to the settings sub-view
    /// (session mode, regenerate pin, audio device, autostart, image
    /// mode, control socket) instead of the qr/pin overview.
    PlayerSettings,
    /// list locally-downloaded songs in the music view (recent first).
    Local,
    /// switch focus to the admin palette and reveal the commands
    /// list. dispatched via `/admin` (or aliases `/commands`,
    /// `/cmds`, `/c`).
    Admin,
    /// open the result panel showing the current playback queue.
    Queue,
    /// open the modal for connecting to (and saving) a new remote
    /// peer. dispatched via `/remote` (singular).
    AddRemote,
    /// list all saved remotes in the result panel. dispatched via
    /// `/remotes` (plural). note: `/r` is already taken by `/radio`.
    ListRemotes,
    /// quit the app.
    Quit,
    /// list every known slash command in the result panel — useful
    /// when users want to discover the full repl vocabulary (the
    /// admin palette only shows admin RPC commands, not slash
    /// commands). dispatched via `/help` or `/?`.
    Help,
    /// clear the playback queue (stops playback and forgets the
    /// queue rows). dispatched via `/clear` or `/cq`.
    ClearQueue,
    /// query a library entity (album/artist/playlist/favorites/radio).
    /// shells dispatch via [`Transport::library_query`] and pipe
    /// the result into the result-panel as if it were an admin
    /// dispatch.
    Library {
        kind: &'static str,
        query: Option<String>,
    },
    /// tune into (listen to) a remote radio station - `/radio listen
    /// <share-link-or-peer-addr> [station_id]`. distinct from
    /// `Library { kind: "radio", .. }`'s `/radio tune <name>`, which
    /// fuzzy-matches a LOCAL station by name and STARTS its broadcaster
    /// (an admin action) - this instead dials a peer directly and
    /// listens, reusing the exact same session `tty::radio::start`
    /// already runs for an incoming `freqhole-player/1` `tune_radio`
    /// command (see that module's doc comment).
    RadioListen {
        peer_addr: String,
        station_id: Option<String>,
    },
    /// scan (list) every radio station a remote peer knows about -
    /// `/radio scan <share-link-or-peer-addr>`. read-only discovery, no
    /// tune/listen - fetches the peer's public `/api/radio/stations`
    /// over the same p2p transport `RadioListen` uses to actually tune.
    RadioScan {
        peer_addr: String,
    },
    /// no-op — empty input or whitespace.
    Empty,
    /// start the local serve subprocess (auto / http / p2p).
    /// shells route to their own subprocess monitor.
    ServeStart {
        kind: ServeKindArg,
    },
    /// stop a running serve subprocess.
    ServeStop,
    /// view or update the autostart config (`server.enabled` /
    /// `federation.enabled`). only changes the persisted config —
    /// takes effect on the next rathole launch. use `/serve-stop`
    /// to stop the currently-running serve subprocess.
    Autostart {
        mode: AutostartMode,
    },
    /// dump local server config + p2p identity + paths into the
    /// result panel. like `server_info` but with extra context that
    /// only the local process knows (node_id, config path, etc.).
    Info,
    /// copy the spume invite link (https://spume.freqhole.net/?r={node_id})
    /// to the system clipboard.
    CopyInvite,
    /// open the spume invite link in the system default browser.
    OpenInvite,
    /// dump the most recent log lines (from the in-memory ring
    /// buffer installed at log-init) into the result panel.
    Logs,
    /// generic admin-rpc dispatch produced by the slash group
    /// commands (`/knock`, `/users`, `/analytics`, `/radio` subs).
    /// shells route this through their existing `admin_dispatch`
    /// path so the result lands in the result panel like any other
    /// admin call.
    AdminDispatch {
        name: &'static str,
        body: serde_json::Value,
    },
    /// recognised name but malformed args. `hint` describes what
    /// the user needs to type instead.
    BadArgs {
        name: &'static str,
        hint: &'static str,
    },
    /// unknown command. `name` is what the user typed (without the
    /// leading `/`).
    Unknown {
        name: String,
    },
}

/// canonical list of known slash command names + one-line help.
/// used by the repl autocompleter and the help hint line.
///
/// commands are roughly grouped:
///   - playback bare verbs (`/play`, `/pause`, `/seek`, `/vol`, ...)
///   - top-level views (`/music`, `/admin`, `/queue`, ...)
///   - subcommand groups (`/library <kind>`, `/serve <sub>`, `/queue <sub>`)
///   - housekeeping (`/help`, `/info`, `/log`, `/quit`)
pub const COMMANDS: &[(&str, &str)] = &[
    ("search", "/search [query]    open music view, seed search"),
    (
        "play",
        "/play [query]      search + play first hit, or resume",
    ),
    ("pause", "/pause             pause playback"),
    ("stop", "/stop              stop playback"),
    ("next", "/next              skip to next track"),
    ("prev", "/prev              skip to previous track"),
    ("seek", "/seek <m:ss|sec>   seek to position"),
    ("vol", "/vol <0-200>       set volume percent"),
    ("music", "/music             focus music view"),
    (
        "videos",
        "/videos [query]    browse/search videos (enter: detail, p: play)",
    ),
    ("series", "/series [query]    list video series"),
    (
        "player",
        "/player            cenotaph-compatible pairing view (qr/pin)",
    ),
    (
        "player-settings",
        "/player-settings   pairing view, opened to settings",
    ),
    ("local", "/local             list local downloaded songs"),
    (
        "fetch",
        "/fetch <url>       queue a yt-dlp fetch job (download + import)",
    ),
    ("queue", "/queue [sub]       show queue (sub: clear)"),
    ("remote", "/remote            connect to a new remote peer"),
    ("remotes", "/remotes           list saved remotes"),
    (
        "library",
        "/library <kind>    album|artist|playlist|favorites|radio",
    ),
    ("album", "/album [query]     browse albums (or search)"),
    ("artist", "/artist [query]    browse artists (or search)"),
    ("playlist", "/playlist [query]  list playlists (or search)"),
    ("favorites", "/favorites         list your favorited songs"),
    ("radio", "/radio             scan known remotes' radio stations"),
    ("help", "/help              list every slash command"),
    ("clear", "/clear             clear the playback queue"),
    (
        "serve",
        "/serve [sub]       start subprocess (sub: http|p2p|stop)",
    ),
    ("http", "/http              start http-only subprocess"),
    ("p2p", "/p2p               start p2p-only subprocess"),
    (
        "serve-stop",
        "/serve-stop        stop the running serve subprocess",
    ),
    (
        "autostart",
        "/autostart [sub]   show/set autostart (sub: off|http|p2p|auto|both)",
    ),
    (
        "info",
        "/info              show server config + p2p node id + paths",
    ),
    (
        "copy-invite",
        "/copy-invite       copy spume invite link to clipboard",
    ),
    (
        "open-invite",
        "/open-invite       open spume invite link in browser",
    ),
    (
        "invite",
        "/invite [sub]      invites (sub: create|link|all|active|revoke|update-role)",
    ),
    (
        "log",
        "/log               show recent log lines (in-memory ring buffer)",
    ),
    (
        "knock",
        "/knock [sub]       knocks (sub: list|all|accept|reject|reject-all|delete)",
    ),
    (
        "users",
        "/users [sub]       users (sub: list|grant|revoke|delete|peer-add|peer-remove)",
    ),
    (
        "peers",
        "/peers [sub]       peers (sub: list|all|remove|restore|hard-delete|reassign)",
    ),
    (
        "analytics",
        "/analytics [sub]   analytics (sub: top-songs|top-artists|listens|summary)",
    ),
    (
        "jobs",
        "/jobs [sub]        live dashboard (stats|running|pending|failed|completed|sessions|list) [search]",
    ),
    (
        "scan",
        "/scan [both|music|video] <path> [tags]|dirs|move|remove|add [both|music|video] <path> [tags]|abort [confirm]",
    ),
    (
        "genre",
        "/genre [sub]       genres (sub: list|stats|songs <id>|add|remove)",
    ),
    (
        "tag",
        "/tag [sub]         album tags (sub: list|search|add|remove|of <album_id>)",
    ),
    (
        "enrich",
        "/enrich [sub]      bulk enrichment (sub: tags|resolve|start|confirm|auto)",
    ),
    (
        "maintenance",
        "/maintenance [sub] maintenance (sub: cleanup-*|backfill-*|hard-delete|run-full|update-*)",
    ),
    ("quit", "/quit              exit rathole"),
];

/// known subcommands per command group, used by `complete_sub` for
/// tab-completion of `/group <sub>` partials. order is the order
/// shown in the flyout / help.
pub const GROUPS: &[(&str, &[(&str, &str)])] = &[
    (
        "library",
        &[
            ("album", "browse albums"),
            ("artist", "browse artists"),
            ("playlist", "list playlists"),
            ("favorites", "list favorited songs"),
            ("radio", "list radio stations"),
        ],
    ),
    (
        "serve",
        &[
            ("http", "start http-only subprocess"),
            ("p2p", "start p2p-only subprocess"),
            ("stop", "stop the running subprocess"),
        ],
    ),
    ("queue", &[("clear", "clear the playback queue")]),
    (
        "knock",
        &[
            ("list", "list pending knocks"),
            ("all", "list all knocks including processed"),
            ("accept", "accept a knock by id"),
            ("reject", "reject a knock by id"),
            ("reject-all", "reject every pending knock"),
            ("delete", "delete a knock by id"),
        ],
    ),
    (
        "invite",
        &[
            ("create", "open invite-create form (regular invite codes)"),
            (
                "link",
                "open account-link form (invite tied to an existing user)",
            ),
            ("all", "list all invites (includes inactive)"),
            ("active", "list active invites only"),
            ("revoke", "open invite revoke form"),
            ("update-role", "open invite update-role form"),
        ],
    ),
    (
        "users",
        &[
            ("list", "list users"),
            ("grant", "grant role: /users grant <id> <role>"),
            ("revoke", "revoke admin: /users revoke <id>"),
            ("delete", "soft-delete a user by id"),
            (
                "peer-add",
                "add peer node: /users peer-add <user_id> <node_id> [instance_name]",
            ),
            (
                "peer-remove",
                "remove peer node: /users peer-remove <user_id> <node_id>",
            ),
        ],
    ),
    (
        "peers",
        &[
            ("list", "list active peers"),
            ("all", "list peers including soft-deleted"),
            (
                "remove",
                "soft-delete peer: /peers remove <user_id> <node_id>",
            ),
            (
                "restore",
                "restore peer: /peers restore <user_id> <node_id>",
            ),
            (
                "hard-delete",
                "hard-delete peer node globally: /peers hard-delete <node_id>",
            ),
            (
                "reassign",
                "move peer to user: /peers reassign <node_id> <user_id>",
            ),
        ],
    ),
    (
        "analytics",
        &[
            ("top-songs", "top played songs"),
            ("top-artists", "top played artists"),
            ("top-albums", "top played albums"),
            ("listens", "per-user listen stats"),
            ("summary", "top songs summary"),
        ],
    ),
    (
        "radio",
        &[
            ("list", "scan known remotes' radio stations"),
            ("start", "start station: /radio start <id>"),
            ("stop", "stop station: /radio stop <id>"),
            ("tune", "tune by name: /radio tune <name>"),
            (
                "listen",
                "listen to a remote station: /radio listen <link-or-peer-addr> [id]",
            ),
            (
                "scan",
                "list a remote peer's stations: /radio scan <link-or-peer-addr>",
            ),
        ],
    ),
    (
        "jobs",
        &[
            ("list", "list recent jobs"),
            ("all", "browse all retained jobs"),
            ("stats", "queue stats (counts per status)"),
            ("running", "inspect currently running jobs"),
            ("pending", "inspect queued jobs"),
            ("failed", "inspect errors and retry failed jobs"),
            ("completed", "inspect retained completed jobs"),
            ("sessions", "browse job sessions"),
            ("cancelled", "inspect cancelled jobs"),
            ("session", "list jobs in a session: /jobs session <id>"),
        ],
    ),
    (
        "scan",
        &[
            ("status", "show active scan monitor"),
            ("form", "open interactive scan form"),
            (
                "add",
                "add directory to active scan: /scan add [both|music|video] <path> [tags]",
            ),
            ("dirs", "list tracked scan directories"),
            ("move", "edit a scanned directory's path or media type"),
            ("remove", "remove a directory from tracking"),
            ("abort", "arm abort confirmation for active scan"),
        ],
    ),
    (
        "genre",
        &[
            ("list", "list all genres"),
            ("stats", "genre stats (song/album counts)"),
            ("songs", "songs in a genre: /genre songs <genre_id>"),
            (
                "add",
                "link genre to album: /genre add <album_id> <genre_id>",
            ),
            (
                "remove",
                "unlink genre: /genre remove <album_id> <genre_id>",
            ),
            ("create", "create a genre: /genre create <name>"),
            ("delete", "delete a genre: /genre delete <genre_id>"),
        ],
    ),
    (
        "tag",
        &[
            ("list", "list all album tags"),
            ("search", "search tags: /tag search <name>"),
            ("of", "tags on an album: /tag of <album_id>"),
            ("add", "add tag to album: /tag add <album_id> <tag_name>"),
            ("remove", "remove tag: /tag remove <album_id> <tag_id>"),
            ("create", "create a tag: /tag create <name>"),
            ("delete", "delete a tag: /tag delete <tag_id>"),
        ],
    ),
    (
        "enrich",
        &[
            ("tags", "open interactive tag picker for enrichment"),
            (
                "resolve",
                "resolve albums by tag ids: /enrich resolve [id ...] [--mode any|all]",
            ),
            (
                "start",
                "start bulk enrichment pipeline: /enrich start [--tag <id>]... [flags]",
            ),
            (
                "confirm",
                "auto-confirm top mb matches: /enrich confirm [--tag <id>]... [flags]",
            ),
            (
                "auto",
                "run full auto enrichment: /enrich auto [--tag <id>]... [flags]",
            ),
        ],
    ),
    (
        "maintenance",
        &[
            (
                "audit-references",
                "queue blob reference audit [repair]; follow progress in jobs",
            ),
            ("cleanup-tags", "delete orphaned tags [dry-run]"),
            ("cleanup-genres", "delete orphaned genres [dry-run]"),
            (
                "cleanup-blobs",
                "hard-delete orphaned media blobs [min-age-days]",
            ),
            ("cleanup-all", "cleanup-tags + cleanup-genres [dry-run]"),
            ("backfill-blake3", "hash missing blake3 [batch_size]"),
            (
                "backfill-fsstore",
                "add already-hashed blobs to FsStore [concurrency] [dry-run]",
            ),
            ("backfill-thumbs", "backfill thumbnails [limit] [dry-run]"),
            (
                "regenerate-video-posters",
                "queue regeneration of existing posters [dry-run]; inspect progress in /jobs",
            ),
            (
                "retranscode-video",
                "queue replacement video renditions [video_id]",
            ),
            (
                "hard-delete",
                "hard-delete old soft-deleted [retention_days] [dry-run]",
            ),
            (
                "run-full",
                "full maintenance pipeline [retention_days] [dry-run]",
            ),
            ("update-image", "refresh server image blob from config"),
            ("update-spume", "extract embedded spume to static dir"),
        ],
    ),
];

/// parse a raw repl input line into a typed action.
pub fn parse(input: &str) -> SlashAction {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return SlashAction::Empty;
    }
    let body = trimmed.strip_prefix('/').unwrap_or(trimmed);
    let (name, rest) = match body.split_once(char::is_whitespace) {
        Some((n, r)) => (n, r.trim()),
        None => (body, ""),
    };
    let arg = if rest.is_empty() {
        None
    } else {
        Some(rest.to_string())
    };

    match name.to_ascii_lowercase().as_str() {
        "search" | "s" | "find" => SlashAction::Search { query: arg },
        "play" | "p" => SlashAction::Play { query: arg },
        "pause" => SlashAction::Pause,
        "stop" => SlashAction::Stop,
        "next" | "skip" | "n" => SlashAction::Next,
        "prev" | "previous" | "back" => SlashAction::Previous,
        "seek" => match arg.as_deref().map(parse_seek) {
            Some(Some(secs)) => SlashAction::Seek { seconds: secs },
            _ => SlashAction::BadArgs {
                name: "seek",
                hint: "usage: /seek <seconds | m:ss>",
            },
        },
        "vol" | "volume" | "v" => match arg.as_deref().and_then(parse_volume) {
            Some(pct) => SlashAction::Volume { percent: pct },
            None => SlashAction::BadArgs {
                name: "vol",
                hint: "usage: /vol <0-200>",
            },
        },
        "music" | "m" => SlashAction::Music,
        "videos" | "video" => SlashAction::Videos { query: arg },
        "series" => SlashAction::Series { query: arg },
        "player" | "pair" | "pairing" => SlashAction::Player,
        "player-settings" | "playersettings" | "pairsettings" => SlashAction::PlayerSettings,
        "local" | "l" => SlashAction::Local,
        "fetch" | "dl" | "download" | "yt" => match arg.as_deref().map(str::trim) {
            Some(url) if !url.is_empty() => SlashAction::AdminDispatch {
                name: "library_fetch",
                body: serde_json::json!({ "url": url }),
            },
            _ => SlashAction::BadArgs {
                name: "fetch",
                hint: "usage: /fetch <url> (yt-dlp — youtube, soundcloud, bandcamp, …)",
            },
        },
        "scan" => parse_scan_sub(arg.as_deref()),
        // /admin is an alias for /help — both surface the slash
        // command list in the result panel.
        "admin" | "a" | "commands" | "cmds" | "c" => SlashAction::Help,
        "queue" | "q!" => match arg
            .as_deref()
            .map(|s| s.split_whitespace().next().unwrap_or(""))
        {
            None | Some("") => SlashAction::Queue,
            Some("clear") => SlashAction::ClearQueue,
            Some(_) => SlashAction::BadArgs {
                name: "queue",
                hint: "usage: /queue [clear]",
            },
        },
        "remote" | "connect" => SlashAction::AddRemote,
        "remotes" => SlashAction::ListRemotes,
        "library" | "lib" => parse_library_sub(arg.as_deref()),
        "album" | "al" => SlashAction::Library {
            kind: "album",
            query: arg,
        },
        "artist" | "ar" => SlashAction::Library {
            kind: "artist",
            query: arg,
        },
        "playlist" | "pl" => SlashAction::Library {
            kind: "playlist",
            query: arg,
        },
        "favorites" | "favs" | "fav" => SlashAction::Library {
            kind: "favorites",
            query: None,
        },
        "radio" | "r" => parse_radio_sub(arg.as_deref()),
        "invite" | "invites" => parse_invite_sub(arg.as_deref()),
        "knock" | "knocks" => parse_knock_sub(arg.as_deref()),
        "users" | "user" => parse_users_sub(arg.as_deref()),
        "peers" | "peer" => parse_peers_sub(arg.as_deref()),
        "analytics" | "stats" => parse_analytics_sub(arg.as_deref()),
        "jobs" | "j" => parse_jobs_sub(arg.as_deref()),
        "genre" | "genres" | "g" => parse_genre_sub(arg.as_deref()),
        "tag" | "tags" | "t" => parse_tag_sub(arg.as_deref()),
        "enrich" | "enr" => parse_enrich_sub(arg.as_deref()),
        "maintenance" | "maint" => parse_maintenance_sub(arg.as_deref()),
        "quit" | "exit" | "q" => SlashAction::Quit,
        "help" | "?" | "h" => SlashAction::Help,
        "clear" | "cq" | "clearqueue" => SlashAction::ClearQueue,
        "serve" => parse_serve_sub(arg.as_deref()),
        "http" | "serve-http" => SlashAction::ServeStart {
            kind: ServeKindArg::Http,
        },
        "p2p" | "serve-p2p" => SlashAction::ServeStart {
            kind: ServeKindArg::P2p,
        },
        "serve-stop" | "servestop" | "stop-serve" => SlashAction::ServeStop,
        "autostart" => parse_autostart_sub(arg.as_deref()),
        "info" => SlashAction::Info,
        "copy-invite" | "copyinvite" | "invite-copy" => SlashAction::CopyInvite,
        "open-invite" | "openinvite" | "invite-open" => SlashAction::OpenInvite,
        "log" => SlashAction::Logs,
        other => SlashAction::Unknown {
            name: other.to_string(),
        },
    }
}

/// parse `/invite [create|link|all|active|revoke|update-role]`.
/// bare `/invite` opens the regular invite-create form.
fn parse_invite_sub(arg: Option<&str>) -> SlashAction {
    let (sub, _rest) = split_sub(arg);
    match sub.as_str() {
        "" | "create" | "generate" | "new" => SlashAction::AdminDispatch {
            name: "__invite_form__",
            body: serde_json::json!({}),
        },
        "link" | "account-link" | "account_link" => SlashAction::AdminDispatch {
            name: "__invite_link_form__",
            body: serde_json::json!({}),
        },
        "all" | "list" | "ls" => SlashAction::AdminDispatch {
            name: "invites_list",
            body: serde_json::json!({}),
        },
        "active" => SlashAction::AdminDispatch {
            name: "invites_list",
            body: serde_json::json!({ "active_only": true }),
        },
        "revoke" => SlashAction::AdminDispatch {
            name: "__invite_revoke_form__",
            body: serde_json::json!({}),
        },
        "update-role" | "update_role" | "rerole" | "role" => SlashAction::AdminDispatch {
            name: "__invite_update_role_form__",
            body: serde_json::json!({}),
        },
        _ => SlashAction::BadArgs {
            name: "invite",
            hint: "usage: /invite [create|link|all|active|revoke|update-role]",
        },
    }
}

/// parse seek args: either bare seconds (`90`) or `m:ss` (`1:30`).
fn parse_seek(s: &str) -> Option<u64> {
    if let Some((m, ss)) = s.split_once(':') {
        let m: u64 = m.trim().parse().ok()?;
        let ss: u64 = ss.trim().parse().ok()?;
        if ss >= 60 {
            return None;
        }
        return Some(m * 60 + ss);
    }
    s.trim().parse().ok()
}

/// parse `/autostart [off|http|p2p|auto|both]` - bare resolves to Show.
fn parse_autostart_sub(arg: Option<&str>) -> SlashAction {
    let sub = arg.and_then(|s| s.split_whitespace().next()).unwrap_or("");
    match sub.to_ascii_lowercase().as_str() {
        "" | "show" | "status" => SlashAction::Autostart {
            mode: AutostartMode::Show,
        },
        "off" | "none" | "disable" | "disabled" | "false" => SlashAction::Autostart {
            mode: AutostartMode::Off,
        },
        "http" => SlashAction::Autostart {
            mode: AutostartMode::Http,
        },
        "p2p" => SlashAction::Autostart {
            mode: AutostartMode::P2p,
        },
        "auto" | "both" | "all" | "on" | "true" => SlashAction::Autostart {
            mode: AutostartMode::Both,
        },
        _ => SlashAction::BadArgs {
            name: "autostart",
            hint: "usage: /autostart [show|off|http|p2p|auto|both]",
        },
    }
}

/// parse `/serve [http|p2p|stop]` - bare resolves to Auto.
fn parse_serve_sub(arg: Option<&str>) -> SlashAction {
    let sub = arg.and_then(|s| s.split_whitespace().next()).unwrap_or("");
    match sub.to_ascii_lowercase().as_str() {
        "" | "auto" => SlashAction::ServeStart {
            kind: ServeKindArg::Auto,
        },
        "http" => SlashAction::ServeStart {
            kind: ServeKindArg::Http,
        },
        "p2p" => SlashAction::ServeStart {
            kind: ServeKindArg::P2p,
        },
        "stop" => SlashAction::ServeStop,
        _ => SlashAction::BadArgs {
            name: "serve",
            hint: "usage: /serve [http|p2p|stop]",
        },
    }
}

/// parse `/library <kind> [query]` - kind is required.
fn parse_library_sub(arg: Option<&str>) -> SlashAction {
    let raw = arg.unwrap_or("").trim();
    if raw.is_empty() {
        return SlashAction::BadArgs {
            name: "library",
            hint: "usage: /library <album|artist|playlist|favorites|radio> [query]",
        };
    }
    let (sub, rest) = match raw.split_once(char::is_whitespace) {
        Some((s, r)) => (s, r.trim()),
        None => (raw, ""),
    };
    let query = if rest.is_empty() {
        None
    } else {
        Some(rest.to_string())
    };
    match sub.to_ascii_lowercase().as_str() {
        "album" | "albums" => SlashAction::Library {
            kind: "album",
            query,
        },
        "artist" | "artists" => SlashAction::Library {
            kind: "artist",
            query,
        },
        "playlist" | "playlists" => SlashAction::Library {
            kind: "playlist",
            query,
        },
        "favorites" | "favs" | "fav" => SlashAction::Library {
            kind: "favorites",
            query: None,
        },
        "radio" | "stations" => SlashAction::Library {
            kind: "radio",
            query,
        },
        _ => SlashAction::BadArgs {
            name: "library",
            hint: "usage: /library <album|artist|playlist|favorites|radio> [query]",
        },
    }
}

/// parse a volume percent (0..=200), tolerating a trailing `%`.
fn parse_volume(s: &str) -> Option<u8> {
    let s = s.trim().trim_end_matches('%').trim();
    let pct: u32 = s.parse().ok()?;
    if pct > 200 {
        return None;
    }
    Some(pct as u8)
}

/// split `<sub> <rest...>` from a raw arg, tolerating empty input.
fn split_sub(arg: Option<&str>) -> (String, String) {
    let raw = arg.unwrap_or("").trim();
    if raw.is_empty() {
        return (String::new(), String::new());
    }
    match raw.split_once(char::is_whitespace) {
        Some((s, r)) => (s.to_ascii_lowercase(), r.trim().to_string()),
        None => (raw.to_ascii_lowercase(), String::new()),
    }
}

/// parse `/knock [list|accept|reject|reject-all|delete] [id]`.
/// bare `/knock` and `/knock list` both list pending knocks.
/// accept defaults to role=user (operators can use the form for
/// finer control).
fn parse_knock_sub(arg: Option<&str>) -> SlashAction {
    let (sub, rest) = split_sub(arg);
    let id = rest.trim();
    match sub.as_str() {
        "" | "list" => SlashAction::AdminDispatch {
            name: "knocks_list",
            body: serde_json::json!({}),
        },
        "all" | "list-all" | "list_all" => SlashAction::AdminDispatch {
            name: "knocks_list_all",
            body: serde_json::json!({}),
        },
        "accept" if !id.is_empty() => SlashAction::AdminDispatch {
            name: "knocks_accept",
            body: serde_json::json!({ "knock_id": id, "role": "User" }),
        },
        "reject" if !id.is_empty() => SlashAction::AdminDispatch {
            name: "knocks_reject",
            body: serde_json::json!({ "knock_id": id }),
        },
        "reject-all" | "rejectall" => SlashAction::AdminDispatch {
            name: "knocks_reject_all",
            body: serde_json::json!({}),
        },
        "delete" if !id.is_empty() => SlashAction::AdminDispatch {
            name: "knocks_delete",
            body: serde_json::json!({ "knock_id": id }),
        },
        _ => SlashAction::BadArgs {
            name: "knock",
            hint: "usage: /knock [list|all|accept <id>|reject <id>|reject-all|delete <id>]",
        },
    }
}

/// parse `/users [list|grant <id> <role>|revoke <id>|delete <id>]`.
/// bare `/users` lists. revoke downgrades to the `User` role.
fn parse_users_sub(arg: Option<&str>) -> SlashAction {
    let (sub, rest) = split_sub(arg);
    let mut tokens = rest.split_whitespace();
    let first = tokens.next().unwrap_or("").trim();
    let second = tokens.next().unwrap_or("").trim();
    match sub.as_str() {
        "" | "list" => SlashAction::AdminDispatch {
            name: "users_list",
            body: serde_json::json!({}),
        },
        "grant" if !first.is_empty() && !second.is_empty() => SlashAction::AdminDispatch {
            name: "users_update_role",
            body: serde_json::json!({ "user_id": first, "role": second }),
        },
        "revoke" if !first.is_empty() => SlashAction::AdminDispatch {
            name: "users_update_role",
            body: serde_json::json!({ "user_id": first, "role": "User" }),
        },
        "delete" if !first.is_empty() => SlashAction::AdminDispatch {
            name: "users_delete",
            body: serde_json::json!({ "user_id": first }),
        },
        "peer-add" | "peer_add" if !first.is_empty() && !second.is_empty() => {
            let instance_name = tokens.collect::<Vec<_>>().join(" ").trim().to_string();
            let mut body =
                serde_json::json!({ "user_id": first, "node_id": second, "instance_name": serde_json::Value::Null });
            if !instance_name.is_empty() {
                body["instance_name"] = serde_json::json!(instance_name);
            }
            SlashAction::AdminDispatch {
                name: "users_add_peer_node",
                body,
            }
        }
        "peer-remove" | "peer_remove" if !first.is_empty() && !second.is_empty() => {
            SlashAction::AdminDispatch {
                name: "users_remove_peer_node",
                body: serde_json::json!({ "user_id": first, "node_id": second }),
            }
        }
        _ => SlashAction::BadArgs {
            name: "users",
            hint: "usage: /users [list|grant <id> <role>|revoke <id>|delete <id>|peer-add <user_id> <node_id> [instance_name]|peer-remove <user_id> <node_id>]",
        },
    }
}

/// parse `/peers [list|all|remove <user_id> <node_id>|restore <user_id> <node_id>|hard-delete <node_id>|reassign <node_id> <user_id>]`.
fn parse_peers_sub(arg: Option<&str>) -> SlashAction {
    let (sub, rest) = split_sub(arg);
    let mut tokens = rest.split_whitespace();
    let first = tokens.next().unwrap_or("").trim();
    let second = tokens.next().unwrap_or("").trim();
    match sub.as_str() {
        "" | "list" => SlashAction::AdminDispatch {
            name: "peers_list_all",
            body: serde_json::json!({ "include_deleted": false }),
        },
        "all" | "list-all" | "list_all" => SlashAction::AdminDispatch {
            name: "peers_list_all",
            body: serde_json::json!({ "include_deleted": true }),
        },
        "remove" if !first.is_empty() && !second.is_empty() => SlashAction::AdminDispatch {
            name: "peers_remove",
            body: serde_json::json!({ "user_id": first, "node_id": second }),
        },
        "restore" if !first.is_empty() && !second.is_empty() => SlashAction::AdminDispatch {
            name: "peers_restore",
            body: serde_json::json!({ "user_id": first, "node_id": second }),
        },
        "hard-delete" | "hard_delete" if !first.is_empty() => SlashAction::AdminDispatch {
            name: "peers_hard_delete",
            body: serde_json::json!({ "node_id": first }),
        },
        "reassign" if !first.is_empty() && !second.is_empty() => SlashAction::AdminDispatch {
            name: "peers_reassign_user",
            body: serde_json::json!({ "node_id": first, "user_id": second }),
        },
        _ => SlashAction::BadArgs {
            name: "peers",
            hint: "usage: /peers [list|all|remove <user_id> <node_id>|restore <user_id> <node_id>|hard-delete <node_id>|reassign <node_id> <user_id>]",
        },
    }
}

/// parse `/analytics [top-songs|top-artists|top-albums|listens|summary]`.
/// bare maps to `summary` (top songs). subs map to the matching
/// `analytics_*` admin RPC. limit defaults to 20.
fn parse_analytics_sub(arg: Option<&str>) -> SlashAction {
    let (sub, _rest) = split_sub(arg);
    let body = serde_json::json!({ "limit": 20 });
    match sub.as_str() {
        "" | "summary" | "top-songs" | "topsongs" | "songs" => SlashAction::AdminDispatch {
            name: "analytics_top_songs",
            body,
        },
        "top-artists" | "topartists" | "artists" => SlashAction::AdminDispatch {
            name: "analytics_top_artists",
            body,
        },
        "top-albums" | "topalbums" | "albums" => SlashAction::AdminDispatch {
            name: "analytics_top_albums",
            body,
        },
        "listens" | "users" | "user-stats" => SlashAction::AdminDispatch {
            name: "analytics_all_user_stats",
            body: serde_json::json!({}),
        },
        _ => SlashAction::BadArgs {
            name: "analytics",
            hint: "usage: /analytics [top-songs|top-artists|top-albums|listens|summary]",
        },
    }
}

/// jobs opens a live overview; filters and sessions open drill-down tabs.
fn parse_jobs_sub(arg: Option<&str>) -> SlashAction {
    let (sub, rest) = split_sub(arg);
    let id = rest.trim();
    match sub.as_str() {
        "" | "stats" | "queue" => SlashAction::Jobs {
            view: "overview".into(),
            query: id.into(),
            session_id: None,
        },
        "list" | "ls" | "all" => SlashAction::Jobs {
            view: "all".into(),
            query: id.into(),
            session_id: None,
        },
        "running" | "pending" | "failed" | "completed" | "complete" | "cancelled" | "sessions" => SlashAction::Jobs {
            view: match sub.as_str() {
                "running" => "Running",
                "pending" => "Pending",
                "failed" => "Failed",
                "completed" | "complete" => "Completed",
                "cancelled" => "Cancelled",
                _ => "sessions",
            }.into(),
            query: id.into(),
            session_id: None,
        },
        "session" | "for" if !id.is_empty() => SlashAction::Jobs {
            view: "all".into(),
            query: String::new(),
            session_id: Some(id.into()),
        },
        _ => SlashAction::BadArgs {
            name: "jobs",
            hint: "usage: /jobs [stats|running|pending|failed|completed|cancelled|sessions|list] [search], /jobs session <id>",
        },
    }
}

/// parse scan commands.
///
/// forms:
/// - `/scan` => open scan monitor for active session (or open form)
/// - `/scan move` => open form to move/relocate a scanned directory
/// - `/scan remove` => open form to remove a directory from tracking
/// - `/scan abort` => arm confirmation
/// - `/scan abort confirm` => cancel pending/running jobs for active session
fn parse_scan_sub(arg: Option<&str>) -> SlashAction {
    let raw = arg.unwrap_or("").trim();
    if raw.is_empty() {
        return SlashAction::AdminDispatch {
            name: "__scan_monitor__",
            body: serde_json::json!({}),
        };
    }
    if raw.eq_ignore_ascii_case("form") {
        return SlashAction::AdminDispatch {
            name: "__scan_form__",
            body: serde_json::json!({}),
        };
    }
    if raw.eq_ignore_ascii_case("status") {
        return SlashAction::AdminDispatch {
            name: "__scan_monitor__",
            body: serde_json::json!({}),
        };
    }
    if raw.eq_ignore_ascii_case("dirs")
        || raw.eq_ignore_ascii_case("directories")
        || raw.eq_ignore_ascii_case("list")
    {
        return SlashAction::AdminDispatch {
            name: "library_list_directories",
            body: serde_json::json!({}),
        };
    }
    if raw.eq_ignore_ascii_case("move")
        || raw.eq_ignore_ascii_case("relocate")
        || raw.eq_ignore_ascii_case("edit")
    {
        return SlashAction::AdminDispatch {
            name: "__scan_move_form__",
            body: serde_json::json!({}),
        };
    }
    if raw.eq_ignore_ascii_case("remove")
        || raw.eq_ignore_ascii_case("rm")
        || raw.eq_ignore_ascii_case("delete")
    {
        return SlashAction::AdminDispatch {
            name: "__scan_remove_form__",
            body: serde_json::json!({}),
        };
    }
    if raw.eq_ignore_ascii_case("abort") {
        return SlashAction::AdminDispatch {
            name: "__scan_abort__",
            body: serde_json::json!({}),
        };
    }
    if raw.eq_ignore_ascii_case("abort confirm") || raw.eq_ignore_ascii_case("abort yes") {
        return SlashAction::AdminDispatch {
            name: "__scan_abort_confirm__",
            body: serde_json::json!({}),
        };
    }
    if let Some(rest) = raw.strip_prefix("add ") {
        let rest = rest.trim();
        if rest.is_empty() {
            return SlashAction::BadArgs {
                name: "scan",
                hint: "usage: /scan add [both|music|video] <path> [tag_csv]",
            };
        }
        let (domain, rest) = strip_scan_domain(rest);
        let (path, tags) = match rest.split_once(char::is_whitespace) {
            Some((p, t)) => (p.trim(), t.trim()),
            None => (rest, ""),
        };
        if path.is_empty() {
            return SlashAction::BadArgs {
                name: "scan",
                hint: "usage: /scan add [both|music|video] <path> [tag_csv]",
            };
        }
        let mut body = serde_json::json!({ "path": path, "recursive": true });
        if let Some(d) = domain {
            body["domain"] = serde_json::json!(d);
        }
        if !tags.is_empty() {
            body["tags"] = serde_json::json!(tags);
        }
        return SlashAction::AdminDispatch {
            name: "__scan_add__",
            body,
        };
    }
    let (domain, raw) = strip_scan_domain(raw);
    let (path, tags) = match raw.split_once(char::is_whitespace) {
        Some((p, t)) => (p.trim(), t.trim()),
        None => (raw, ""),
    };
    if path.is_empty() {
        return SlashAction::BadArgs {
            name: "scan",
            hint: "usage: /scan [both|music|video] <path> [tag_csv]",
        };
    }
    let mut body = serde_json::json!({ "path": path, "recursive": true });
    if let Some(d) = domain {
        body["domain"] = serde_json::json!(d);
    }
    if !tags.is_empty() {
        body["tags"] = serde_json::json!(tags);
    }
    SlashAction::AdminDispatch {
        name: "library_scan",
        body,
    }
}

/// strip an optional media-type keyword; omission uses grimoire's both-domain default.
fn strip_scan_domain(s: &str) -> (Option<&'static str>, &str) {
    let (first, rest) = s.split_once(char::is_whitespace).unwrap_or((s, ""));
    match first {
        first if first.eq_ignore_ascii_case("both") => (Some("both"), rest.trim_start()),
        first if first.eq_ignore_ascii_case("video") => (Some("video"), rest.trim_start()),
        first if first.eq_ignore_ascii_case("music") => (Some("music"), rest.trim_start()),
        _ => (None, s),
    }
}

/// parse `/genre [list|stats|songs <id>|create <name>|delete <id>|add <album_id> <genre_id>|remove <album_id> <genre_id>]`.
/// bare and `list` show all genres.
fn parse_genre_sub(arg: Option<&str>) -> SlashAction {
    let (sub, rest) = split_sub(arg);
    let mut tokens = rest.split_whitespace();
    let first = tokens.next().unwrap_or("").trim();
    let second_and_rest = rest
        .trim_start()
        .strip_prefix(first)
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let second = tokens.next().unwrap_or("").trim();
    match sub.as_str() {
        "" | "list" | "ls" => SlashAction::AdminDispatch {
            name: "genres_list_with_stats",
            body: serde_json::json!({}),
        },
        "stats" => SlashAction::AdminDispatch {
            name: "genres_stats",
            body: serde_json::json!({}),
        },
        "songs" if !first.is_empty() => SlashAction::AdminDispatch {
            name: "genres_songs",
            body: serde_json::json!({ "genre_id": first }),
        },
        "get" if !first.is_empty() => SlashAction::AdminDispatch {
            name: "genres_get",
            body: serde_json::json!({ "genre_id": first }),
        },
        "create" | "new" if !second_and_rest.is_empty() => SlashAction::AdminDispatch {
            name: "genres_create",
            body: serde_json::json!({ "name": format!("{first} {second_and_rest}").trim().to_string() }),
        },
        "delete" | "rm" if !first.is_empty() => SlashAction::AdminDispatch {
            name: "genres_delete",
            body: serde_json::json!({ "genre_id": first }),
        },
        "add" if !first.is_empty() && !second.is_empty() => SlashAction::AdminDispatch {
            name: "genres_add_to_album",
            body: serde_json::json!({ "album_id": first, "genre_id": second }),
        },
        "remove" | "unlink" if !first.is_empty() && !second.is_empty() => {
            SlashAction::AdminDispatch {
                name: "genres_remove_from_album",
                body: serde_json::json!({ "album_id": first, "genre_id": second }),
            }
        }
        "of" | "for" if !first.is_empty() => SlashAction::AdminDispatch {
            name: "genres_album_genres",
            body: serde_json::json!({ "album_id": first }),
        },
        _ => SlashAction::BadArgs {
            name: "genre",
            hint: "usage: /genre [list|stats|songs <id>|of <album_id>|add <album_id> <genre_id>|remove <album_id> <genre_id>|create <name>|delete <id>]",
        },
    }
}

/// parse `/tag [list|search <q>|of <album_id>|add <album_id> <name>|remove <album_id> <tag_id>|create <name>|delete <id>]`.
fn parse_tag_sub(arg: Option<&str>) -> SlashAction {
    let (sub, rest) = split_sub(arg);
    let mut tokens = rest.split_whitespace();
    let first = tokens.next().unwrap_or("").trim();
    let second_and_rest = rest
        .trim_start()
        .strip_prefix(first)
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let second = tokens.next().unwrap_or("").trim();
    match sub.as_str() {
        "" | "list" | "ls" => SlashAction::AdminDispatch {
            name: "tags_list",
            body: serde_json::json!({}),
        },
        "search" | "find" | "q" if !first.is_empty() => SlashAction::AdminDispatch {
            name: "tags_query",
            body: serde_json::json!({ "search": format!("{first} {second_and_rest}").trim().to_string() }),
        },
        "get" if !first.is_empty() => SlashAction::AdminDispatch {
            name: "tags_get",
            body: serde_json::json!({ "tag_id": first }),
        },
        "of" | "for" if !first.is_empty() => SlashAction::AdminDispatch {
            name: "tags_album_tags",
            body: serde_json::json!({ "album_id": first }),
        },
        "add" if !first.is_empty() && !second.is_empty() => SlashAction::AdminDispatch {
            name: "tags_add_to_album",
            body: serde_json::json!({ "album_id": first, "tag_name": format!("{second} {}", tokens.collect::<Vec<_>>().join(" ")).trim().to_string() }),
        },
        "remove" | "unlink" if !first.is_empty() && !second.is_empty() => {
            SlashAction::AdminDispatch {
                name: "tags_remove_from_album",
                body: serde_json::json!({ "album_id": first, "tag_id": second }),
            }
        }
        "create" | "new" if !first.is_empty() => SlashAction::AdminDispatch {
            name: "tags_create",
            body: serde_json::json!({ "name": format!("{first} {second_and_rest}").trim().to_string() }),
        },
        "delete" | "rm" if !first.is_empty() => SlashAction::AdminDispatch {
            name: "tags_delete",
            body: serde_json::json!({ "tag_id": first }),
        },
        _ => SlashAction::BadArgs {
            name: "tag",
            hint: "usage: /tag [list|search <q>|of <album_id>|add <album_id> <name>|remove <album_id> <tag_id>|create <name>|delete <id>]",
        },
    }
}

/// flags parsed by [`parse_enrich_flags`] — covers start/confirm/auto subs.
struct EnrichFlags {
    tag_ids: Vec<String>,
    mode: Option<String>,
    force: bool,
    sources: Option<Vec<String>>,
    confidence: Option<f64>,
    gap: Option<f64>,
    priority: Option<i64>,
}

/// walk `rest` tokens and extract enrichment flags used by start/confirm/auto.
/// returns `Err` with a static hint string on a parse failure.
fn parse_enrich_flags(rest: &str) -> Result<EnrichFlags, &'static str> {
    let tokens: Vec<&str> = rest.split_whitespace().collect();
    let mut tag_ids: Vec<String> = Vec::new();
    let mut mode: Option<String> = None;
    let mut force = false;
    let mut sources: Option<Vec<String>> = None;
    let mut confidence: Option<f64> = None;
    let mut gap: Option<f64> = None;
    let mut priority: Option<i64> = None;
    let mut i = 0;
    while i < tokens.len() {
        match tokens[i] {
            "--tag" => {
                i += 1;
                if let Some(t) = tokens.get(i) {
                    tag_ids.push(t.to_string());
                }
            }
            "--mode" => {
                i += 1;
                match tokens.get(i).copied() {
                    Some("any") => mode = Some("any".to_string()),
                    Some("all") => mode = Some("all".to_string()),
                    _ => return Err("mode must be any or all"),
                }
            }
            "--force" => force = true,
            "--sources" => {
                i += 1;
                if let Some(t) = tokens.get(i) {
                    sources = Some(
                        t.split(',')
                            .map(|s| s.trim().to_ascii_lowercase())
                            .filter(|s| !s.is_empty())
                            .collect(),
                    );
                }
            }
            "--confidence" => {
                i += 1;
                match tokens.get(i).and_then(|t| t.parse::<f64>().ok()) {
                    Some(v) => confidence = Some(v),
                    None => return Err("confidence must be a number"),
                }
            }
            "--gap" => {
                i += 1;
                match tokens.get(i).and_then(|t| t.parse::<f64>().ok()) {
                    Some(v) => gap = Some(v),
                    None => return Err("gap must be a number"),
                }
            }
            "--priority" => {
                i += 1;
                match tokens.get(i).and_then(|t| t.parse::<i64>().ok()) {
                    Some(v) => priority = Some(v),
                    None => return Err("priority must be a number"),
                }
            }
            _ => {}
        }
        i += 1;
    }
    Ok(EnrichFlags {
        tag_ids,
        mode,
        force,
        sources,
        confidence,
        gap,
        priority,
    })
}

/// parse `/enrich [tags|resolve|start|confirm|auto] [flags]`.
fn parse_enrich_sub(arg: Option<&str>) -> SlashAction {
    let (sub, rest) = split_sub(arg);
    match sub.as_str() {
        "" => SlashAction::BadArgs {
            name: "enrich",
            hint: "usage: /enrich [tags|resolve|start|confirm|auto] - see /help for details",
        },
        "tags" => SlashAction::AdminDispatch {
            name: "__enrich_tags_form__",
            body: serde_json::json!({}),
        },
        "resolve" => {
            // positional tokens are tag ids; --mode and --tag are optional.
            let tokens: Vec<&str> = rest.split_whitespace().collect();
            let mut tag_ids: Vec<String> = Vec::new();
            let mut mode: Option<String> = None;
            let mut i = 0;
            while i < tokens.len() {
                match tokens[i] {
                    "--mode" => {
                        i += 1;
                        match tokens.get(i).copied() {
                            Some("any") => mode = Some("any".to_string()),
                            Some("all") => mode = Some("all".to_string()),
                            _ => {
                                return SlashAction::BadArgs {
                                    name: "enrich",
                                    hint: "mode must be any or all",
                                }
                            }
                        }
                    }
                    "--tag" => {
                        i += 1;
                        if let Some(t) = tokens.get(i) {
                            tag_ids.push(t.to_string());
                        }
                    }
                    tok if !tok.starts_with('-') => {
                        tag_ids.push(tok.to_string());
                    }
                    _ => {}
                }
                i += 1;
            }
            let mut body = serde_json::json!({});
            if !tag_ids.is_empty() {
                body["tag_ids"] = serde_json::json!(tag_ids);
            }
            if let Some(m) = mode {
                body["mode"] = serde_json::json!(m);
            }
            SlashAction::AdminDispatch {
                name: "music_enrichment_resolve",
                body,
            }
        }
        "start" => match parse_enrich_flags(&rest) {
            Err(hint) => SlashAction::BadArgs {
                name: "enrich",
                hint,
            },
            Ok(f) => {
                let mut body = serde_json::json!({});
                if !f.tag_ids.is_empty() {
                    body["tag_ids"] = serde_json::json!(f.tag_ids);
                }
                if let Some(m) = f.mode {
                    body["mode"] = serde_json::json!(m);
                }
                if f.force {
                    body["force"] = serde_json::json!(true);
                }
                if let Some(s) = f.sources {
                    body["sources"] = serde_json::json!(s);
                }
                if let Some(p) = f.priority {
                    body["priority"] = serde_json::json!(p);
                }
                SlashAction::AdminDispatch {
                    name: "music_enrichment_bulk_start",
                    body,
                }
            }
        },
        "confirm" => match parse_enrich_flags(&rest) {
            Err(hint) => SlashAction::BadArgs {
                name: "enrich",
                hint,
            },
            Ok(f) => {
                let mut body = serde_json::json!({});
                if !f.tag_ids.is_empty() {
                    body["tag_ids"] = serde_json::json!(f.tag_ids);
                }
                if let Some(m) = f.mode {
                    body["mode"] = serde_json::json!(m);
                }
                if let Some(c) = f.confidence {
                    body["min_confidence"] = serde_json::json!(c);
                }
                if let Some(g) = f.gap {
                    body["min_gap"] = serde_json::json!(g);
                }
                SlashAction::AdminDispatch {
                    name: "music_enrichment_bulk_auto_confirm",
                    body,
                }
            }
        },
        "auto" => match parse_enrich_flags(&rest) {
            Err(hint) => SlashAction::BadArgs {
                name: "enrich",
                hint,
            },
            Ok(f) => {
                let mut body = serde_json::json!({});
                if !f.tag_ids.is_empty() {
                    body["tag_ids"] = serde_json::json!(f.tag_ids);
                }
                if let Some(m) = f.mode {
                    body["mode"] = serde_json::json!(m);
                }
                if f.force {
                    body["force"] = serde_json::json!(true);
                }
                if let Some(s) = f.sources {
                    body["sources"] = serde_json::json!(s);
                }
                if let Some(c) = f.confidence {
                    body["min_confidence"] = serde_json::json!(c);
                }
                if let Some(g) = f.gap {
                    body["min_gap"] = serde_json::json!(g);
                }
                if let Some(p) = f.priority {
                    body["priority"] = serde_json::json!(p);
                }
                SlashAction::AdminDispatch {
                    name: "music_enrichment_bulk_auto",
                    body,
                }
            }
        },
        _ => SlashAction::BadArgs {
            name: "enrich",
            hint: "usage: /enrich [tags|resolve|start|confirm|auto] - see /help for details",
        },
    }
}

/// parse `/radio [list|start <id>|stop <id>|tune <name>]`. bare and
/// `list` scan every known remote's public radio stations (see
/// `tty::radio::scan_all_remote_stations`) - NOT rathole's own local
/// stations, which almost always sit empty (no station-creation ui
/// exists here). unknown subs fall back to legacy fuzzy-match-and-tune
/// (against LOCAL stations, to start their broadcaster) so `/radio
/// mellow` still works.
fn parse_radio_sub(arg: Option<&str>) -> SlashAction {
    let raw = arg.unwrap_or("").trim();
    if raw.is_empty() {
        return SlashAction::Library {
            kind: "radio",
            query: None,
        };
    }
    let (sub, rest) = match raw.split_once(char::is_whitespace) {
        Some((s, r)) => (s.to_ascii_lowercase(), r.trim().to_string()),
        None => (raw.to_ascii_lowercase(), String::new()),
    };
    let id = rest.trim();
    match sub.as_str() {
        "list" => SlashAction::Library {
            kind: "radio",
            query: None,
        },
        "start" | "play" if !id.is_empty() => SlashAction::AdminDispatch {
            name: "radio_supervisor_start",
            body: serde_json::json!({ "station_id": id }),
        },
        "stop" if !id.is_empty() => SlashAction::AdminDispatch {
            name: "radio_supervisor_stop",
            body: serde_json::json!({ "station_id": id }),
        },
        "tune" if !id.is_empty() => SlashAction::Library {
            kind: "radio",
            query: Some(id.to_string()),
        },
        "listen" | "join" if !id.is_empty() => parse_radio_listen(id),
        "scan" if !id.is_empty() => parse_radio_scan(id),
        // start/stop/tune/listen/scan without an id is a usage error.
        "start" | "stop" | "play" | "tune" | "listen" | "join" | "scan" => SlashAction::BadArgs {
            name: "radio",
            hint: "usage: /radio [list|start <id>|stop <id>|tune <name>|listen <link-or-peer-addr> [id]|scan <link-or-peer-addr>]",
        },
        // unknown sub - legacy fuzzy-match-and-tune.
        _ => SlashAction::Library {
            kind: "radio",
            query: Some(raw.to_string()),
        },
    }
}

/// parses the arg of `/radio scan <arg>` into a [`SlashAction::RadioScan`]
/// `arg` is either a share link/token (any kind, only the embedded
/// peer/node id is used - unlike `parse_radio_listen` this doesn't need a
/// `radio_station` entity share specifically, since scanning lists every
/// station a peer has, not one particular one) or a raw peer_addr.
fn parse_radio_scan(arg: &str) -> SlashAction {
    let peer_addr = crate::share::decode_radio_share(arg)
        .map(|s| s.peer_addr)
        .unwrap_or_else(|| arg.trim().to_string());
    if peer_addr.is_empty() {
        return SlashAction::BadArgs {
            name: "radio",
            hint: "usage: /radio scan <link-or-peer-addr>",
        };
    }
    SlashAction::RadioScan { peer_addr }
}

/// parses the arg of `/radio listen <arg>` (or `join`) into a
/// [`SlashAction::RadioListen`] - `arg` is either a share link/token
/// (decoded via [`crate::share::decode_radio_share`]) or a raw
/// `<peer_addr> [station_id]` pair, peer_addr first.
fn parse_radio_listen(arg: &str) -> SlashAction {
    if let Some(share) = crate::share::decode_radio_share(arg) {
        return SlashAction::RadioListen {
            peer_addr: share.peer_addr,
            station_id: Some(share.station_id),
        };
    }
    let (peer_addr, station_id) = match arg.split_once(char::is_whitespace) {
        Some((p, rest)) => {
            let rest = rest.trim();
            (
                p.trim(),
                if rest.is_empty() {
                    None
                } else {
                    Some(rest.to_string())
                },
            )
        }
        None => (arg.trim(), None),
    };
    if peer_addr.is_empty() {
        return SlashAction::BadArgs {
            name: "radio",
            hint: "usage: /radio listen <link-or-peer-addr> [station_id]",
        };
    }
    SlashAction::RadioListen {
        peer_addr: peer_addr.to_string(),
        station_id,
    }
}

/// best-match autocompletion for a partial command name. returns
/// the canonical command names that have `partial` as a prefix
/// (case-insensitive). `partial` may include the leading `/`.
pub fn complete(partial: &str) -> Vec<&'static str> {
    let p = partial.trim().trim_start_matches('/').to_ascii_lowercase();
    if p.is_empty() {
        return COMMANDS.iter().map(|(n, _)| *n).collect();
    }
    COMMANDS
        .iter()
        .filter_map(|(n, _)| if n.starts_with(&p) { Some(*n) } else { None })
        .collect()
}

/// best-match autocompletion for a `/group <sub>` partial. returns
/// the matching subcommand names from the [`GROUPS`] table for the
/// given `group`, filtered by `sub_partial` prefix. used by the
/// flyout (and tab-completion) so users discover subcommands
/// without needing to know them upfront. returns an empty vec when
/// the group is unknown.
pub fn complete_sub(group: &str, sub_partial: &str) -> Vec<&'static str> {
    let g = group.to_ascii_lowercase();
    let p = sub_partial.trim().to_ascii_lowercase();
    let Some((_, subs)) = GROUPS
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case(&g))
    else {
        return vec![];
    };
    subs.iter()
        .filter_map(|(n, _)| {
            if p.is_empty() || n.starts_with(&p) {
                Some(*n)
            } else {
                None
            }
        })
        .collect()
}

/// which top-level focus a slash action implies, if any. shells use
/// this when an action transitions between views.
pub fn focus_for(action: &SlashAction) -> Option<Focus> {
    match action {
        SlashAction::Search { .. } | SlashAction::Music | SlashAction::Local => {
            Some(Focus::MusicView)
        }
        SlashAction::Videos { .. } => Some(Focus::VideoView),
        SlashAction::Admin => Some(Focus::AdminPalette),
        _ => None,
    }
}

/// scan a `radio_stations_list` payload for the station whose name
/// best matches `query`. tries: case-insensitive equality, then
/// startswith, then substring. returns the station id if found.
/// the payload may be either a raw `Vec<RadioStation>` (tty) or
/// wrapped in `{ items: [...] }` (web).
pub fn match_station_id(data: &Option<serde_json::Value>, query: Option<&str>) -> Option<String> {
    let q = query?.trim().to_lowercase();
    if q.is_empty() {
        return None;
    }
    let raw = data.as_ref()?;
    let arr = raw
        .as_array()
        .or_else(|| raw.get("items").and_then(|v| v.as_array()))
        .or_else(|| raw.get("stations").and_then(|v| v.as_array()))?;

    let mut exact: Option<String> = None;
    let mut prefix: Option<String> = None;
    let mut contains: Option<String> = None;
    for s in arr {
        let id = s.get("id").and_then(|v| v.as_str()).map(|s| s.to_string());
        let name = s
            .get("name")
            .and_then(|v| v.as_str())
            .map(|s| s.to_lowercase());
        let (Some(id), Some(name)) = (id, name) else {
            continue;
        };
        if name == q && exact.is_none() {
            exact = Some(id.clone());
        }
        if name.starts_with(&q) && prefix.is_none() {
            prefix = Some(id.clone());
        }
        if name.contains(&q) && contains.is_none() {
            contains = Some(id);
        }
    }
    exact.or(prefix).or(contains)
}

/// parse `/maintenance <sub> [args...]`. dispatches to the
/// `maintenance_*` admin-rpc commands. flag tokens accepted:
/// `dry-run`, `dry`, `--dry-run`.
fn parse_maintenance_sub(arg: Option<&str>) -> SlashAction {
    let (sub, rest) = split_sub(arg);
    let tokens: Vec<&str> = rest.split_whitespace().collect();
    // generic bare-flag presence check (accepts both `foo` and `--foo`)
    let has_token = |name: &str| tokens.iter().any(|t| t.trim_start_matches("--") == name);
    let has_flag = |name: &str| name == "dry-run" && (has_token("dry-run") || has_token("dry"));
    // first positional token that's not a known flag
    let first_positional = tokens
        .iter()
        .find(|t| !matches!(**t, "dry-run" | "dry" | "--dry-run"))
        .copied();
    // value immediately following a `scan-dir`/`--scan-dir` token, if present
    let scan_dir = tokens
        .iter()
        .position(|t| matches!(*t, "scan-dir" | "--scan-dir"))
        .and_then(|i| tokens.get(i + 1))
        .map(|s| s.to_string());
    // directory-phase sub-job toggles, shared by repair-library/repair-thumbnails
    let no_embedded_art = has_token("no-embedded-art");
    let no_directory_art = has_token("no-directory-art");
    let remove_overapplied = has_token("remove-overapplied");
    // video-thumbnail sub-job toggle, used by the full repair-library command
    let no_video_thumbnails = has_token("no-video-thumbnails");
    let bad = |hint: &'static str| SlashAction::BadArgs {
        name: "maintenance",
        hint,
    };
    match sub.as_str() {
        "" | "help" | "list" => bad(
            "usage: /maintenance <audit-references [repair]|cleanup-tags|cleanup-genres|cleanup-artists|cleanup-albums|cleanup-video-series|cleanup-taxons|cleanup-contentless-blobs|cleanup-blobs|cleanup-all|backfill-blake3|backfill-fsstore|backfill-thumbs|hard-delete|hard-delete-videos|run-full|repair-library|repair-waveforms|repair-thumbnails|repair-video-thumbnails|regenerate-video-thumbnails|retranscode-video [video_id]|reorganize-library|reorganize-library-plan|update-image|update-spume> [args]",
        ),
        "cleanup-tags" | "cleanup_tags" => SlashAction::AdminDispatch {
            name: "maintenance_cleanup_orphaned_tags",
            body: serde_json::json!({ "dry_run": has_flag("dry-run") }),
        },
        "cleanup-genres" | "cleanup_genres" => SlashAction::AdminDispatch {
            name: "maintenance_cleanup_orphaned_genres",
            body: serde_json::json!({ "dry_run": has_flag("dry-run") }),
        },
        "cleanup-artists" | "cleanup_artists" => SlashAction::AdminDispatch {
            name: "maintenance_cleanup_orphaned_artists",
            body: serde_json::json!({ "dry_run": has_flag("dry-run") }),
        },
        "cleanup-albums" | "cleanup_albums" => SlashAction::AdminDispatch {
            name: "maintenance_cleanup_orphaned_albums",
            body: serde_json::json!({ "dry_run": has_flag("dry-run") }),
        },
        "cleanup-video-series" | "cleanup_video_series" => SlashAction::AdminDispatch {
            name: "maintenance_cleanup_orphaned_video_series",
            body: serde_json::json!({ "dry_run": has_flag("dry-run") }),
        },
        "cleanup-taxons" | "cleanup_taxons" => SlashAction::AdminDispatch {
            name: "maintenance_cleanup_orphaned_taxons",
            body: serde_json::json!({ "dry_run": has_flag("dry-run") }),
        },
        "cleanup-contentless-blobs" | "cleanup_contentless_blobs" => SlashAction::AdminDispatch {
            name: "maintenance_cleanup_contentless_blobs",
            body: serde_json::json!({ "dry_run": has_flag("dry-run") }),
        },
        "cleanup-all" | "cleanup_all" => SlashAction::AdminDispatch {
            name: "maintenance_cleanup_all",
            body: serde_json::json!({ "dry_run": has_flag("dry-run") }),
        },
        "cleanup-blobs" | "cleanup_blobs" => {
            let min_age_days = first_positional
                .and_then(|t| t.parse::<f64>().ok())
                .unwrap_or(30.0);
            if min_age_days < 0.0 {
                return bad(
                    "usage: /maintenance cleanup-blobs [min-age-days >= 0, default 30] [dry-run]",
                );
            }
            SlashAction::AdminDispatch {
                name: "maintenance_cleanup_orphaned_blobs",
                body: serde_json::json!({ "min_age_days": min_age_days, "dry_run": has_flag("dry-run") }),
            }
        }
        "backfill-blake3" | "backfill_blake3" | "blake3" => {
            let batch_size = first_positional
                .and_then(|t| t.parse::<i64>().ok())
                .unwrap_or(100);
            if batch_size <= 0 {
                return bad("usage: /maintenance backfill-blake3 [batch_size > 0, default 100]");
            }
            SlashAction::AdminDispatch {
                name: "maintenance_backfill_blake3",
                body: serde_json::json!({ "batch_size": batch_size }),
            }
        }
        "audit-references" | "audit_references" => SlashAction::AdminDispatch {
            name: "maintenance_audit_blob_references",
            body: serde_json::json!({ "repair": has_token("repair") }),
        },
        "backfill-fsstore" | "backfill_fsstore" | "fsstore" => {
            let concurrency = first_positional
                .and_then(|t| t.parse::<i64>().ok())
                .unwrap_or(16);
            if concurrency <= 0 {
                return bad(
                    "usage: /maintenance backfill-fsstore [concurrency > 0, default 16] [dry-run]",
                );
            }
            SlashAction::AdminDispatch {
                name: "maintenance_backfill_fsstore",
                body: serde_json::json!({
                    "concurrency": concurrency,
                    "dry_run": has_flag("dry-run"),
                }),
            }
        }
        "backfill-thumbs" | "backfill_thumbs" | "backfill-thumbnails" | "thumbs" => {
            let limit = first_positional.and_then(|t| t.parse::<u32>().ok());
            let mut body = serde_json::json!({ "dry_run": has_flag("dry-run") });
            if let Some(l) = limit {
                body["limit"] = serde_json::json!(l);
            }
            SlashAction::AdminDispatch {
                name: "maintenance_backfill_thumbnails",
                body,
            }
        }
        "hard-delete" | "hard_delete" => {
            let retention_days = first_positional
                .and_then(|t| t.parse::<u32>().ok())
                .unwrap_or(30);
            SlashAction::AdminDispatch {
                name: "maintenance_hard_delete_old_records",
                body: serde_json::json!({
                    "retention_days": retention_days,
                    "dry_run": has_flag("dry-run"),
                }),
            }
        }
        "hard-delete-videos" | "hard_delete_videos" => {
            let retention_days = first_positional
                .and_then(|t| t.parse::<u32>().ok())
                .unwrap_or(30);
            SlashAction::AdminDispatch {
                name: "maintenance_hard_delete_old_videos",
                body: serde_json::json!({
                    "retention_days": retention_days,
                    "dry_run": has_flag("dry-run"),
                }),
            }
        }
        "run-full" | "run_full" | "full" => {
            let retention_days = first_positional
                .and_then(|t| t.parse::<u32>().ok())
                .unwrap_or(30);
            SlashAction::AdminDispatch {
                name: "maintenance_run_full",
                body: serde_json::json!({
                    "retention_days": retention_days,
                    "dry_run": has_flag("dry-run"),
                }),
            }
        }
        "update-image" | "update_image" | "server-image" => SlashAction::AdminDispatch {
            name: "maintenance_update_server_image",
            body: serde_json::json!({}),
        },
        "update-spume" | "update_spume" | "spume" => SlashAction::AdminDispatch {
            name: "maintenance_update_spume",
            body: serde_json::json!({}),
        },
        "repair-library" | "repair_library" | "repair" => SlashAction::AdminDispatch {
            name: "maintenance_repair_library",
            body: serde_json::json!({
                "dry_run": has_flag("dry-run"),
                "scan_directory": scan_dir,
                "backfill_embedded_art": !no_embedded_art,
                "backfill_directory_art": !no_directory_art,
                "remove_overapplied": remove_overapplied,
                "backfill_video_thumbnails": !no_video_thumbnails,
            }),
        },
        "repair-waveforms" | "repair_waveforms" | "repair-waveform" => SlashAction::AdminDispatch {
            name: "maintenance_repair_library_waveforms",
            body: serde_json::json!({ "dry_run": has_flag("dry-run"), "scan_directory": scan_dir }),
        },
        "repair-thumbnails" | "repair_thumbnails" | "repair-images" | "repair-thumbs" => {
            SlashAction::AdminDispatch {
                name: "maintenance_repair_library_thumbnails",
                body: serde_json::json!({
                    "dry_run": has_flag("dry-run"),
                    "scan_directory": scan_dir,
                    "backfill_embedded_art": !no_embedded_art,
                    "backfill_directory_art": !no_directory_art,
                    "remove_overapplied": remove_overapplied,
                }),
            }
        }
        "repair-video-thumbnails" | "repair_video_thumbnails" | "repair-video-thumbs" => {
            SlashAction::AdminDispatch {
                name: "maintenance_repair_library_video_thumbnails",
                body: serde_json::json!({
                    "dry_run": has_flag("dry-run"),
                    "scan_directory": scan_dir,
                }),
            }
        }
        "regenerate-video-posters" | "regenerate-video-thumbnails" | "regenerate_video_thumbnails"
        | "regenerate-video-thumbs" => SlashAction::AdminDispatch {
            name: "maintenance_regenerate_library_video_thumbnails",
            body: serde_json::json!({
                "dry_run": has_flag("dry-run"),
                "scan_directory": scan_dir,
            }),
        },
        "retranscode-video" | "retranscode_video" => SlashAction::AdminDispatch {
            name: "maintenance_retranscode_video_renditions",
            body: serde_json::json!({ "video_id": first_positional }),
        },
        "reorganize-library" | "reorganize_library" | "reorganize" => {
            let Some(target_directory) = first_positional else {
                return bad(
                    "usage: /maintenance reorganize-library <target_directory> [domain=music|video|both] [dry-run] [no-embed-tags] [source-music-dir <dir>] [source-video-dir <dir>]",
                );
            };
            let domain = tokens
                .iter()
                .position(|t| matches!(*t, "domain" | "--domain"))
                .and_then(|i| tokens.get(i + 1))
                .copied()
                .unwrap_or("both");
            let source_music_directory = tokens
                .iter()
                .position(|t| matches!(*t, "source-music-dir" | "--source-music-dir"))
                .and_then(|i| tokens.get(i + 1))
                .map(|s| s.to_string());
            let source_video_directory = tokens
                .iter()
                .position(|t| matches!(*t, "source-video-dir" | "--source-video-dir"))
                .and_then(|i| tokens.get(i + 1))
                .map(|s| s.to_string());
            let embed_tags = !has_token("no-embed-tags");
            SlashAction::AdminDispatch {
                name: "maintenance_reorganize_library_enqueue",
                body: serde_json::json!({
                    "target_directory": target_directory,
                    "domain": domain,
                    "source_music_directory": source_music_directory,
                    "source_video_directory": source_video_directory,
                    "dry_run": has_flag("dry-run"),
                    "embed_tags": embed_tags,
                }),
            }
        }
        "reorganize-library-plan" | "reorganize_library_plan" | "reorganize-plan" => {
            let Some(target_directory) = first_positional else {
                return bad(
                    "usage: /maintenance reorganize-library-plan <target_directory> [domain=music|video|both] [source-music-dir <dir>] [source-video-dir <dir>]",
                );
            };
            let domain = tokens
                .iter()
                .position(|t| matches!(*t, "domain" | "--domain"))
                .and_then(|i| tokens.get(i + 1))
                .copied()
                .unwrap_or("both");
            let source_music_directory = tokens
                .iter()
                .position(|t| matches!(*t, "source-music-dir" | "--source-music-dir"))
                .and_then(|i| tokens.get(i + 1))
                .map(|s| s.to_string());
            let source_video_directory = tokens
                .iter()
                .position(|t| matches!(*t, "source-video-dir" | "--source-video-dir"))
                .and_then(|i| tokens.get(i + 1))
                .map(|s| s.to_string());
            SlashAction::AdminDispatch {
                name: "maintenance_reorganize_library_plan",
                body: serde_json::json!({
                    "target_directory": target_directory,
                    "domain": domain,
                    "source_music_directory": source_music_directory,
                    "source_video_directory": source_video_directory,
                }),
            }
        }
        _ => bad(
            "usage: /maintenance <audit-references [repair]|cleanup-tags|cleanup-genres|cleanup-artists|cleanup-albums|cleanup-video-series|cleanup-taxons|cleanup-contentless-blobs|cleanup-blobs|cleanup-all|backfill-blake3|backfill-fsstore|backfill-thumbs|hard-delete|hard-delete-videos|run-full|repair-library [no-embedded-art] [no-directory-art] [remove-overapplied] [no-video-thumbnails]|repair-waveforms|repair-thumbnails [no-embedded-art] [no-directory-art] [remove-overapplied]|repair-video-thumbnails|regenerate-video-thumbnails|retranscode-video [video_id]|reorganize-library <target_directory> [domain=music|video|both] [dry-run] [no-embed-tags]|reorganize-library-plan <target_directory> [domain=music|video|both]|update-image|update-spume> [args]",
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maintenance_retranscode_uses_shared_admin_action() {
        for (command, video_id) in [
            ("/maintenance retranscode-video", None),
            ("/maintenance retranscode-video video-1", Some("video-1")),
        ] {
            assert_eq!(
                parse(command),
                SlashAction::AdminDispatch {
                    name: "maintenance_retranscode_video_renditions",
                    body: serde_json::json!({ "video_id": video_id }),
                }
            );
        }
    }

    #[test]
    fn reference_audit_requires_explicit_repair_flag() {
        for (command, repair) in [
            ("/maintenance audit-references", false),
            ("/maintenance audit-references repair", true),
            ("/maintenance audit-references --repair", true),
        ] {
            assert_eq!(
                parse(command),
                SlashAction::AdminDispatch {
                    name: "maintenance_audit_blob_references",
                    body: serde_json::json!({ "repair": repair }),
                }
            );
        }
    }

    #[test]
    fn parses_play_with_query() {
        assert_eq!(
            parse("/play smooth jams"),
            SlashAction::Play {
                query: Some("smooth jams".into())
            }
        );
    }

    #[test]
    fn parses_play_bare() {
        assert_eq!(parse("/play"), SlashAction::Play { query: None });
    }

    #[test]
    fn parses_seek_seconds() {
        assert_eq!(parse("/seek 90"), SlashAction::Seek { seconds: 90 });
    }

    #[test]
    fn parses_seek_mmss() {
        assert_eq!(parse("/seek 1:30"), SlashAction::Seek { seconds: 90 });
    }

    #[test]
    fn rejects_bad_seek() {
        assert!(matches!(parse("/seek nope"), SlashAction::BadArgs { .. }));
    }

    #[test]
    fn parses_volume() {
        assert_eq!(parse("/vol 80%"), SlashAction::Volume { percent: 80 });
    }

    #[test]
    fn empty_is_empty() {
        assert_eq!(parse("   "), SlashAction::Empty);
    }

    #[test]
    fn unknown_preserves_name() {
        assert_eq!(
            parse("/whatever"),
            SlashAction::Unknown {
                name: "whatever".into()
            }
        );
    }

    #[test]
    fn complete_prefix() {
        assert!(complete("/p").contains(&"play"));
        assert!(complete("/p").contains(&"pause"));
        assert!(complete("/p").contains(&"prev"));
    }

    #[test]
    fn match_station_prefers_exact() {
        let data = serde_json::json!([
            { "id": "s1", "name": "Smooth Jams" },
            { "id": "s2", "name": "Smooth Jazz" },
        ]);
        assert_eq!(
            match_station_id(&Some(data), Some("Smooth Jams")).as_deref(),
            Some("s1")
        );
    }

    #[test]
    fn match_station_falls_back_to_substring() {
        let data = serde_json::json!({
            "items": [
                { "id": "x", "name": "Late Night Lo-Fi" },
                { "id": "y", "name": "Morning Jazz" },
            ]
        });
        assert_eq!(
            match_station_id(&Some(data), Some("jazz")).as_deref(),
            Some("y")
        );
    }

    #[test]
    fn match_station_returns_none_for_no_match() {
        let data = serde_json::json!([{ "id": "x", "name": "Smooth Jams" }]);
        assert!(match_station_id(&Some(data), Some("metal")).is_none());
    }

    #[test]
    fn parses_serve_subcommands() {
        assert!(matches!(
            parse("/serve"),
            SlashAction::ServeStart {
                kind: ServeKindArg::Auto
            }
        ));
        assert!(matches!(
            parse("/serve http"),
            SlashAction::ServeStart {
                kind: ServeKindArg::Http
            }
        ));
        assert!(matches!(
            parse("/serve p2p"),
            SlashAction::ServeStart {
                kind: ServeKindArg::P2p
            }
        ));
        assert!(matches!(parse("/serve stop"), SlashAction::ServeStop));
        assert!(matches!(parse("/serve nope"), SlashAction::BadArgs { .. }));
    }

    #[test]
    fn parses_queue_subcommands() {
        assert_eq!(parse("/queue"), SlashAction::Queue);
        assert_eq!(parse("/queue clear"), SlashAction::ClearQueue);
        assert!(matches!(parse("/queue nope"), SlashAction::BadArgs { .. }));
    }

    #[test]
    fn parses_library_subcommands() {
        assert_eq!(
            parse("/library album"),
            SlashAction::Library {
                kind: "album",
                query: None
            }
        );
        assert_eq!(
            parse("/library artist coltrane"),
            SlashAction::Library {
                kind: "artist",
                query: Some("coltrane".into())
            }
        );
        assert_eq!(
            parse("/library favorites"),
            SlashAction::Library {
                kind: "favorites",
                query: None
            }
        );
        assert!(matches!(parse("/library"), SlashAction::BadArgs { .. }));
        assert!(matches!(
            parse("/library bogus"),
            SlashAction::BadArgs { .. }
        ));
    }

    #[test]
    fn complete_sub_returns_known_subs() {
        assert!(complete_sub("serve", "").contains(&"http"));
        assert!(complete_sub("serve", "h").contains(&"http"));
        assert!(complete_sub("library", "a").contains(&"album"));
        assert!(complete_sub("library", "a").contains(&"artist"));
        assert!(complete_sub("queue", "").contains(&"clear"));
        assert!(complete_sub("unknown", "").is_empty());
        assert!(complete_sub("knock", "").contains(&"accept"));
        assert!(complete_sub("users", "").contains(&"grant"));
        assert!(complete_sub("analytics", "top-").contains(&"top-songs"));
        assert!(complete_sub("radio", "").contains(&"start"));
        assert!(complete_sub("peers", "").contains(&"reassign"));
        assert!(complete_sub("knock", "").contains(&"all"));
        assert!(complete_sub("users", "").contains(&"peer-add"));
    }

    #[test]
    fn parses_knock_subcommands() {
        assert!(matches!(
            parse("/knock"),
            SlashAction::AdminDispatch {
                name: "knocks_list",
                ..
            }
        ));
        assert!(matches!(
            parse("/knock list"),
            SlashAction::AdminDispatch {
                name: "knocks_list",
                ..
            }
        ));
        assert!(matches!(
            parse("/knock all"),
            SlashAction::AdminDispatch {
                name: "knocks_list_all",
                ..
            }
        ));
        assert!(matches!(
            parse("/knock accept abc123"),
            SlashAction::AdminDispatch {
                name: "knocks_accept",
                ..
            }
        ));
        assert!(matches!(
            parse("/knock reject abc123"),
            SlashAction::AdminDispatch {
                name: "knocks_reject",
                ..
            }
        ));
        assert!(matches!(
            parse("/knock reject-all"),
            SlashAction::AdminDispatch {
                name: "knocks_reject_all",
                ..
            }
        ));
        assert!(matches!(
            parse("/knock delete abc123"),
            SlashAction::AdminDispatch {
                name: "knocks_delete",
                ..
            }
        ));
        // missing id => bad args
        assert!(matches!(
            parse("/knock accept"),
            SlashAction::BadArgs { name: "knock", .. }
        ));
    }

    #[test]
    fn parses_users_subcommands() {
        assert!(matches!(
            parse("/users"),
            SlashAction::AdminDispatch {
                name: "users_list",
                ..
            }
        ));
        assert!(matches!(
            parse("/users grant uid Admin"),
            SlashAction::AdminDispatch {
                name: "users_update_role",
                ..
            }
        ));
        assert!(matches!(
            parse("/users revoke uid"),
            SlashAction::AdminDispatch {
                name: "users_update_role",
                ..
            }
        ));
        assert!(matches!(
            parse("/users delete uid"),
            SlashAction::AdminDispatch {
                name: "users_delete",
                ..
            }
        ));
        assert!(matches!(
            parse("/users peer-add uid node123 workstation"),
            SlashAction::AdminDispatch {
                name: "users_add_peer_node",
                ..
            }
        ));
        assert!(matches!(
            parse("/users peer-remove uid node123"),
            SlashAction::AdminDispatch {
                name: "users_remove_peer_node",
                ..
            }
        ));
        assert!(matches!(
            parse("/users grant uid"),
            SlashAction::BadArgs { name: "users", .. }
        ));
    }

    #[test]
    fn parses_peers_subcommands() {
        assert!(matches!(
            parse("/peers"),
            SlashAction::AdminDispatch {
                name: "peers_list_all",
                ..
            }
        ));
        assert!(matches!(
            parse("/peers all"),
            SlashAction::AdminDispatch {
                name: "peers_list_all",
                ..
            }
        ));
        assert!(matches!(
            parse("/peers remove u1 n1"),
            SlashAction::AdminDispatch {
                name: "peers_remove",
                ..
            }
        ));
        assert!(matches!(
            parse("/peers restore u1 n1"),
            SlashAction::AdminDispatch {
                name: "peers_restore",
                ..
            }
        ));
        assert!(matches!(
            parse("/peers hard-delete n1"),
            SlashAction::AdminDispatch {
                name: "peers_hard_delete",
                ..
            }
        ));
        assert!(matches!(
            parse("/peers reassign n1 u2"),
            SlashAction::AdminDispatch {
                name: "peers_reassign_user",
                ..
            }
        ));
    }

    #[test]
    fn parses_scan_subcommands() {
        assert!(matches!(
            parse("/scan"),
            SlashAction::AdminDispatch {
                name: "__scan_monitor__",
                ..
            }
        ));
        assert!(matches!(
            parse("/scan form"),
            SlashAction::AdminDispatch {
                name: "__scan_form__",
                ..
            }
        ));
        assert!(matches!(
            parse("/scan add /tmp/music jazz,live"),
            SlashAction::AdminDispatch {
                name: "__scan_add__",
                ..
            }
        ));
        assert!(matches!(
            parse("/scan abort"),
            SlashAction::AdminDispatch {
                name: "__scan_abort__",
                ..
            }
        ));
        assert!(matches!(
            parse("/scan abort confirm"),
            SlashAction::AdminDispatch {
                name: "__scan_abort_confirm__",
                ..
            }
        ));
        assert!(matches!(
            parse("/scan /tmp/music"),
            SlashAction::AdminDispatch {
                name: "library_scan",
                ..
            }
        ));
        assert!(matches!(
            parse("/scan /tmp/music jazz,live"),
            SlashAction::AdminDispatch {
                name: "library_scan",
                ..
            }
        ));
        match parse("/scan video /tmp/movies") {
            SlashAction::AdminDispatch { name, body } => {
                assert_eq!(name, "library_scan");
                assert_eq!(body["domain"], "video");
                assert_eq!(body["path"], "/tmp/movies");
            }
            other => panic!("expected AdminDispatch, got {other:?}"),
        }
        match parse("/scan add video /tmp/movies tv,drama") {
            SlashAction::AdminDispatch { name, body } => {
                assert_eq!(name, "__scan_add__");
                assert_eq!(body["domain"], "video");
                assert_eq!(body["path"], "/tmp/movies");
                assert_eq!(body["tags"], "tv,drama");
            }
            other => panic!("expected AdminDispatch, got {other:?}"),
        }
        for (prefix, command) in [("/scan", "library_scan"), ("/scan add", "__scan_add__")] {
            for domain in ["both", "BOTH"] {
                match parse(&format!("{prefix} {domain} /tmp/media jazz,drama")) {
                    SlashAction::AdminDispatch { name, body } => {
                        assert_eq!(name, command);
                        assert_eq!(body["domain"], "both");
                        assert_eq!(body["path"], "/tmp/media");
                        assert_eq!(body["tags"], "jazz,drama");
                        assert_eq!(body["recursive"], true);
                    }
                    other => panic!("expected AdminDispatch, got {other:?}"),
                }
            }
            for domain in ["both", "music", "video"] {
                assert!(matches!(
                    parse(&format!("{prefix} {domain}")),
                    SlashAction::BadArgs { .. }
                ));
            }
        }
        // no domain keyword uses grimoire's own default (both) -
        // `body` simply has no `domain` key in this case.
        match parse("/scan /tmp/music") {
            SlashAction::AdminDispatch { name, body } => {
                assert_eq!(name, "library_scan");
                assert!(body.get("domain").is_none());
            }
            other => panic!("expected AdminDispatch, got {other:?}"),
        }
    }

    #[test]
    fn parses_analytics_subcommands() {
        assert!(matches!(
            parse("/analytics"),
            SlashAction::AdminDispatch {
                name: "analytics_top_songs",
                ..
            }
        ));
        assert!(matches!(
            parse("/analytics top-artists"),
            SlashAction::AdminDispatch {
                name: "analytics_top_artists",
                ..
            }
        ));
        assert!(matches!(
            parse("/analytics listens"),
            SlashAction::AdminDispatch {
                name: "analytics_all_user_stats",
                ..
            }
        ));
    }

    #[test]
    fn parses_radio_subcommands() {
        // bare + list both list stations.
        assert_eq!(
            parse("/radio"),
            SlashAction::Library {
                kind: "radio",
                query: None
            }
        );
        assert_eq!(
            parse("/radio list"),
            SlashAction::Library {
                kind: "radio",
                query: None
            }
        );
        assert!(matches!(
            parse("/radio start station-1"),
            SlashAction::AdminDispatch {
                name: "radio_supervisor_start",
                ..
            }
        ));
        assert!(matches!(
            parse("/radio stop station-1"),
            SlashAction::AdminDispatch {
                name: "radio_supervisor_stop",
                ..
            }
        ));
        assert_eq!(
            parse("/radio tune mellow"),
            SlashAction::Library {
                kind: "radio",
                query: Some("mellow".into()),
            }
        );
        // legacy fuzzy match still works.
        assert_eq!(
            parse("/radio mellow jams"),
            SlashAction::Library {
                kind: "radio",
                query: Some("mellow jams".into()),
            }
        );
    }

    #[test]
    fn parses_radio_listen_subcommand() {
        // raw peer_addr, no station id.
        assert_eq!(
            parse("/radio listen deadbeefcafe"),
            SlashAction::RadioListen {
                peer_addr: "deadbeefcafe".into(),
                station_id: None,
            }
        );
        // raw peer_addr + station id.
        assert_eq!(
            parse("/radio listen deadbeefcafe abc123"),
            SlashAction::RadioListen {
                peer_addr: "deadbeefcafe".into(),
                station_id: Some("abc123".into()),
            }
        );
        // `/radio join` is an alias.
        assert_eq!(
            parse("/radio join deadbeefcafe abc123"),
            SlashAction::RadioListen {
                peer_addr: "deadbeefcafe".into(),
                station_id: Some("abc123".into()),
            }
        );
        // missing arg is a usage error.
        assert!(matches!(
            parse("/radio listen"),
            SlashAction::BadArgs { name: "radio", .. }
        ));
        // a real radio_station share token also decodes correctly.
        let token = {
            use base64::Engine as _;
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
                serde_json::json!({
                    "v": 2,
                    "k": "entity",
                    "sn": "deadbeefcafe",
                    "ek": "radio_station",
                    "i": "abc123",
                })
                .to_string(),
            )
        };
        assert_eq!(
            parse(&format!("/radio listen {token}")),
            SlashAction::RadioListen {
                peer_addr: "deadbeefcafe".into(),
                station_id: Some("abc123".into()),
            }
        );
    }

    #[test]
    fn parses_radio_scan_subcommand() {
        // raw peer_addr.
        assert_eq!(
            parse("/radio scan deadbeefcafe"),
            SlashAction::RadioScan {
                peer_addr: "deadbeefcafe".into(),
            }
        );
        // missing arg is a usage error.
        assert!(matches!(
            parse("/radio scan"),
            SlashAction::BadArgs { name: "radio", .. }
        ));
        // any share link (not just radio_station kind) resolves to its
        // embedded node id - scanning lists every station, not one.
        let token = {
            use base64::Engine as _;
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
                serde_json::json!({
                    "v": 2,
                    "k": "entity",
                    "sn": "deadbeefcafe",
                    "ek": "radio_station",
                    "i": "abc123",
                })
                .to_string(),
            )
        };
        assert_eq!(
            parse(&format!("/radio scan {token}")),
            SlashAction::RadioScan {
                peer_addr: "deadbeefcafe".into(),
            }
        );
    }

    #[test]
    fn parses_enrich_tags() {
        assert!(matches!(
            parse("/enrich tags"),
            SlashAction::AdminDispatch {
                name: "__enrich_tags_form__",
                ..
            }
        ));
    }

    #[test]
    fn parses_enrich_auto_no_args_dispatches() {
        match parse("/enrich auto") {
            SlashAction::AdminDispatch {
                name: "music_enrichment_bulk_auto",
                body,
            } => {
                assert_eq!(body, serde_json::json!({}));
            }
            other => panic!("expected AdminDispatch, got {other:?}"),
        }
    }

    #[test]
    fn parses_enrich_resolve_positional() {
        match parse("/enrich resolve tag1 tag2 --mode all") {
            SlashAction::AdminDispatch {
                name: "music_enrichment_resolve",
                body,
            } => {
                let ids = body["tag_ids"].as_array().unwrap();
                assert_eq!(ids.len(), 2);
                assert_eq!(ids[0].as_str(), Some("tag1"));
                assert_eq!(ids[1].as_str(), Some("tag2"));
                assert_eq!(body["mode"].as_str(), Some("all"));
            }
            other => panic!("expected AdminDispatch, got {other:?}"),
        }
    }

    #[test]
    fn parses_enrich_resolve_bad_mode() {
        assert!(matches!(
            parse("/enrich resolve --mode bogus"),
            SlashAction::BadArgs { name: "enrich", .. }
        ));
    }

    #[test]
    fn parses_enrich_auto_flags() {
        match parse("/enrich auto --tag abc --tag def --force --confidence 0.9") {
            SlashAction::AdminDispatch {
                name: "music_enrichment_bulk_auto",
                body,
            } => {
                let ids = body["tag_ids"].as_array().unwrap();
                assert_eq!(ids.len(), 2);
                assert_eq!(ids[0].as_str(), Some("abc"));
                assert_eq!(ids[1].as_str(), Some("def"));
                assert_eq!(body["force"].as_bool(), Some(true));
                assert!((body["min_confidence"].as_f64().unwrap() - 0.9).abs() < 1e-9);
            }
            other => panic!("expected AdminDispatch, got {other:?}"),
        }
    }

    #[test]
    fn parses_enrich_start_sources_and_priority() {
        match parse("/enrich start --tag t1 --sources mb,lastfm --priority 5 --mode any") {
            SlashAction::AdminDispatch {
                name: "music_enrichment_bulk_start",
                body,
            } => {
                let sources = body["sources"].as_array().unwrap();
                assert!(sources.iter().any(|s| s.as_str() == Some("mb")));
                assert!(sources.iter().any(|s| s.as_str() == Some("lastfm")));
                assert_eq!(body["priority"].as_i64(), Some(5));
                assert_eq!(body["mode"].as_str(), Some("any"));
            }
            other => panic!("expected AdminDispatch, got {other:?}"),
        }
    }

    #[test]
    fn parses_enrich_confirm_confidence_gap() {
        match parse("/enrich confirm --confidence 0.85 --gap 0.1") {
            SlashAction::AdminDispatch {
                name: "music_enrichment_bulk_auto_confirm",
                body,
            } => {
                assert!((body["min_confidence"].as_f64().unwrap() - 0.85).abs() < 1e-9);
                assert!((body["min_gap"].as_f64().unwrap() - 0.1).abs() < 1e-9);
            }
            other => panic!("expected AdminDispatch, got {other:?}"),
        }
    }

    #[test]
    fn parses_enrich_bare_is_bad_args() {
        assert!(matches!(
            parse("/enrich"),
            SlashAction::BadArgs { name: "enrich", .. }
        ));
    }

    #[test]
    fn parses_enrich_bad_priority() {
        assert!(matches!(
            parse("/enrich start --priority notanumber"),
            SlashAction::BadArgs { name: "enrich", .. }
        ));
    }

    #[test]
    fn complete_sub_enrich() {
        assert!(complete_sub("enrich", "").contains(&"tags"));
        assert!(complete_sub("enrich", "").contains(&"resolve"));
        assert!(complete_sub("enrich", "").contains(&"start"));
        assert!(complete_sub("enrich", "").contains(&"confirm"));
        assert!(complete_sub("enrich", "").contains(&"auto"));
        assert!(complete_sub("enrich", "s").contains(&"start"));
    }

    #[test]
    fn parses_fetch_with_url() {
        match parse("/fetch https://www.youtube.com/watch?v=abc") {
            SlashAction::AdminDispatch { name, body } => {
                assert_eq!(name, "library_fetch");
                assert_eq!(
                    body.get("url").and_then(|v| v.as_str()),
                    Some("https://www.youtube.com/watch?v=abc")
                );
            }
            other => panic!("expected AdminDispatch, got {other:?}"),
        }
    }

    #[test]
    fn rejects_bare_fetch() {
        assert!(matches!(
            parse("/fetch"),
            SlashAction::BadArgs { name: "fetch", .. }
        ));
        assert!(matches!(
            parse("/fetch   "),
            SlashAction::BadArgs { name: "fetch", .. }
        ));
    }

    #[test]
    fn fetch_aliases() {
        for alias in [
            "/dl https://x.test/y",
            "/download https://x.test/y",
            "/yt https://x.test/y",
        ] {
            match parse(alias) {
                SlashAction::AdminDispatch {
                    name: "library_fetch",
                    ..
                } => {}
                other => panic!("alias {alias} did not dispatch: {other:?}"),
            }
        }
    }
}
