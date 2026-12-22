import { createSignal, Show, onMount, onCleanup, For } from "solid-js";
import { invoke, Channel } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { useNavigate } from "@solidjs/router";
import { resolvePath, directoryDisplayName } from "../util/resolvePath";
import AdvancedPreferencesToggles from "../components/AdvancedPreferencesToggles";

// step flow: welcome → config → running → admin → music → done
type SetupStep = "welcome" | "config" | "running" | "admin" | "preferences" | "music" | "done";

interface DependencyCheckResult {
  ffmpeg_path: string | null;
  ffmpeg_installed: boolean;
  ffprobe_path: string | null;
  ffprobe_installed: boolean;
  ytdlp_path: string | null;
  ytdlp_installed: boolean;
  can_proceed: boolean;
}

interface SetupResult {
  success: boolean;
  config_path: string;
  data_dir: string;
  root_user_id: string | null;
  root_username: string | null;
  admin_user_id: string | null;
  admin_username: string | null;
  invite_code: string | null;
  errors: string[];
  error: {
    error_type: string;
    detail: string;
    details: DataDirReport | null;
  } | null;
}

interface DataDirReport {
  canonical_data_dir: string;
  config_file: boolean;
  grimoire_db: {
    users: number | null;
    songs: number | null;
    highest_migration: number | null;
    counts_unavailable: boolean;
  } | null;
  haruspex_db: boolean;
  reliquary_db: boolean;
  identity_key: boolean;
  blob_storage: boolean;
  backups: string[];
  backup_exclusion: string;
}

interface CreateAdminResult {
  success: boolean;
  user_id: string | null;
  username: string | null;
  error: string | null;
}

interface ScanResult {
  success: boolean;
  jobs_created: number;
  message: string;
}

interface MusicDir {
  path: string;
  tags: string[];
  domain: "music" | "video" | "both";
  scanned: boolean;
}

interface SetupStatus {
  needs_setup: boolean;
  config_exists: boolean;
  has_root_user: boolean | null;
  config_path: string | null;
  data_dir: string | null;
}

export default function SetupView() {
  const navigate = useNavigate();
  const [step, setStep] = createSignal<SetupStep>("welcome");
  // appDataDir is fixed - where config lives (system app data dir)
  const [appDataDir, setAppDataDir] = createSignal("");
  // dataDir is customizable - where database/cache/media live (defaults to appDataDir)
  const [dataDir, setDataDir] = createSignal("");
  const [existingConfig, setExistingConfig] = createSignal<{
    dataDir: string;
    configPath: string;
  } | null>(null);
  // fetchMusicDir backs both fetch_music and fetch_video's output_dir -
  // where fetched/uploaded music AND video filez are stored
  const [fetchMusicDir, setFetchMusicDir] = createSignal("");
  const [serverName, setServerName] = createSignal("freqhole");
  let serverNameEdited = false;
  const [serverImage, setServerImage] = createSignal<string | null>(null);
  const [username, setUsername] = createSignal("");
  const [controlSocketEnabled, setControlSocketEnabled] = createSignal(false);
  // setup results
  const [error, setError] = createSignal("");
  const [loading, setLoading] = createSignal(false);
  const [dirReport, setDirReport] = createSignal<DataDirReport | null>(null);
  const [inspectedDir, setInspectedDir] = createSignal<string | null>(null);
  const [inspecting, setInspecting] = createSignal(false);
  const [confirmation, setConfirmation] = createSignal("");
  let inspectionId = 0;
  // music step state
  const [musicDirs, setMusicDirs] = createSignal<MusicDir[]>([]);
  const [scanning, setScanning] = createSignal(false);
  // advanced config toggle
  const [showAdvanced, setShowAdvanced] = createSignal(false);
  // running under flatpak - only browsed (portal-brokered) folders are
  // writable there, so typed paths get disabled for data-dir/fetch-music-dir
  const [isFlatpak, setIsFlatpak] = createSignal(false);
  // dependency check state
  const [depCheck, setDepCheck] = createSignal<DependencyCheckResult | null>(null);
  const [depCheckLoading, setDepCheckLoading] = createSignal(true);
  // federation options
  const [federationEnabled, setFederationEnabled] = createSignal(true);
  const [knockingEnabled, setKnockingEnabled] = createSignal(true);
  const [remoteAdminEnabled, setRemoteAdminEnabled] = createSignal(true);
  const [radioEnabled, setRadioEnabled] = createSignal(true);
  const [fetchMusicEnabled, setFetchMusicEnabled] = createSignal(true);
  // job progress state for done step
  const [jobProgress, setJobProgress] = createSignal<{
    directory: string;
    songsAdded: number;
    jobsPending: number;
    jobsTotal: number;
    domain: "music" | "video";
  } | null>(null);
  const [jobsComplete, setJobsComplete] = createSignal(false);
  // cleanup function for event listener
  let unlistenProgress: (() => void) | null = null;

  onMount(async () => {
    void invoke<string>("get_default_server_name")
      .then((name) => {
        if (!serverNameEdited) setServerName(name);
      })
      .catch((cause) => {
        console.error("could not get the default server name:", cause);
      });
    try {
      // check external dependencies (ffmpeg, yt-dlp)
      const deps = await invoke<DependencyCheckResult>("check_dependencies");
      setDepCheck(deps);
      setFetchMusicEnabled(true);
      setDepCheckLoading(false);

      setIsFlatpak(await invoke<boolean>("is_flatpak").catch(() => false));

      // get default data directory (system app data dir)
      const dir = await invoke<string | null>("get_default_data_dir");
      setAppDataDir(dir || "");
      setDataDir(dir || ""); // default data dir to same location
      // default fetch music dir to data_dir/fetch
      if (dir) {
        setFetchMusicDir(`${dir}/fetch`);
      }

      // get os username for default
      const osUser = await invoke<string>("get_os_username");
      setUsername(osUser);

      // check if already set up
      const status = await invoke<SetupStatus>("check_setup_status");
      if (status.needs_setup && status.data_dir) {
        setDataDir(status.data_dir);
        setFetchMusicDir(`${status.data_dir}/fetch`);
        if (status.config_path) {
          setExistingConfig({ dataDir: status.data_dir, configPath: status.config_path });
        }
      }
      if (!status.needs_setup) {
        // setup is complete, redirect to logs
        navigate("/logs", { replace: true });
        return;
      }

      await inspectDirectory(dataDir());

      // subscribe to job lifecycle events via the typed broker channel
      const channel = new Channel<{
        kind: string;
        evt?: unknown;
        reason?: unknown;
      }>();
      channel.onmessage = (frame) => {
        if (frame.kind !== "event") return;
        const evt = frame.evt as { kind?: string; details?: Record<string, unknown> } | undefined;
        if (!evt) return;
        if (evt.kind === "progress" && evt.details && typeof evt.details === "object") {
          const d = evt.details as {
            directory?: string;
            songs_added?: number;
            jobs_pending?: number;
            jobs_total?: number;
            domain?: "music" | "video";
          };
          setJobProgress({
            directory: d.directory ?? "",
            songsAdded: d.songs_added ?? 0,
            jobsPending: d.jobs_pending ?? 0,
            jobsTotal: d.jobs_total ?? 0,
            domain: d.domain ?? "music",
          });
        } else if (evt.kind === "completed") {
          setJobsComplete(true);
        }
      };
      const jobEventsSessionId = await invoke<string>("jobs_events_subscribe", {
        filter: null,
        events: channel,
        targetPeer: null,
      });
      unlistenProgress = () => {
        void invoke("jobs_events_unsubscribe", {
          sessionId: jobEventsSessionId,
        });
      };
    } catch (e) {
      console.error("init error:", e);
      setError(`could not check setup status: ${String(e)}`);
      setDepCheckLoading(false);
    }
  });

  onCleanup(() => {
    inspectionId++;
    if (unlistenProgress) {
      unlistenProgress();
    }
  });

  function hasExistingData(report: DataDirReport) {
    return report.config_file || report.grimoire_db !== null || report.haruspex_db
      || report.reliquary_db || report.identity_key || report.blob_storage
      || report.backups.length > 0;
  }

  function existingReport() {
    const report = dirReport();
    return report && hasExistingData(report) ? report : undefined;
  }

  function canRunSetup() {
    const report = dirReport();
    return !!report && !!dataDir() && !!serverName() && !loading() && !inspecting()
      && inspectedDir() === dataDir()
      && (!hasExistingData(report) || confirmation() === report.canonical_data_dir);
  }

  function changeDataDir(path: string) {
    inspectionId++;
    setDataDir(path);
    setDirReport(null);
    setInspectedDir(null);
    setConfirmation("");
    setInspecting(false);
    setError("");
  }

  function configPathFor(path: string) {
    const config = existingConfig();
    return config?.dataDir === path ? config.configPath : `${path}/freqhole-config.toml`;
  }

  async function inspectDirectory(path: string) {
    const id = ++inspectionId;
    setDirReport(null);
    setInspectedDir(null);
    setConfirmation("");
    setError("");
    if (!path) {
      setInspecting(false);
      return;
    }
    setInspecting(true);
    try {
      const report = await invoke<DataDirReport>("inspect_setup_dir", {
        configPath: configPathFor(path),
        dataDir: path,
      });
      if (id !== inspectionId || path !== dataDir()) return;
      setDirReport(report);
      setInspectedDir(path);
    } catch (cause) {
      if (id !== inspectionId || path !== dataDir()) return;
      setError(`could not inspect the data directory: ${String(cause)}`);
    } finally {
      if (id === inspectionId) setInspecting(false);
    }
  }

  async function browseDir() {
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        title: "choose data directory",
        defaultPath: dataDir() || appDataDir() || undefined,
      });
      if (selected) {
        const path = await resolvePath(selected as string);
        changeDataDir(path);
        await inspectDirectory(path);
      }
    } catch (e) {
      console.error("browse error:", e);
    }
  }

  async function browseFetchMusicDir() {
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        title: "choose music storage directory",
        defaultPath: fetchMusicDir() || dataDir() || undefined,
      });
      if (selected) {
        setFetchMusicDir(await resolvePath(selected as string));
      }
    } catch (e) {
      console.error("browse fetch music dir error:", e);
    }
  }

  async function browseImage() {
    try {
      const selected = await open({
        directory: false,
        multiple: false,
        title: "choose server icon image",
        filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "gif", "webp"] }],
      });
      if (selected) {
        setServerImage(await resolvePath(selected as string));
      }
    } catch (e) {
      console.error("browse image error:", e);
    }
  }

  // core setup - creates config, database, and root user (no admin)
  async function runSetup() {
    const report = dirReport();
    if (!report || !canRunSetup()) return;
    setLoading(true);
    setError("");
    setStep("running");

    try {
      const configPath = configPathFor(dataDir());

      const result = await invoke<SetupResult>("run_setup_core", {
        configPath,
        dataDir: dataDir(),
        serverName: serverName(),
        serverPort: 8081,
        imagePath: serverImage(),
        fetchMusicDir: fetchMusicDir() || null,
        federationEnabled: federationEnabled(),
        knockingEnabled: knockingEnabled(),
        remoteAdminEnabled: remoteAdminEnabled(),
        radioEnabled: radioEnabled(),
        fetchMusicEnabled: fetchMusicEnabled(),
        controlSocketEnabled: controlSocketEnabled(),
        existingDataConfirmation: hasExistingData(report) ? confirmation() : null,
      });

      if (result.success) {
        // core setup done, now go to admin user step
        setStep("admin");
      } else if (result.error?.error_type === "existing_data_found" && result.error.details) {
        setDirReport(result.error.details);
        setInspectedDir(dataDir());
        setConfirmation("");
        setStep("config");
      } else if (result.error?.error_type === "setup_pending_storage_move") {
        setError(result.error.detail);
        setStep("config");
      } else {
        const errorMsg = result.errors.join("; ") || "setup failed";
        throw new Error(errorMsg);
      }
    } catch (e) {
      setError(String(e));
      // go back to config step on error so user can retry
      setStep("config");
    } finally {
      setLoading(false);
    }
  }

  // create admin user
  async function createAdmin() {
    setLoading(true);
    setError("");

    try {
      const result = await invoke<CreateAdminResult>("create_admin_user", {
        username: username() || "admin",
      });

      if (result.success) {
        setStep("preferences");
      } else {
        throw new Error(result.error || "failed to create admin user");
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }

  async function addMusicDir() {
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        title: "choose music directory",
      });
      if (selected) {
        const resolved = await resolvePath(selected as string);
        setMusicDirs([
          ...musicDirs(),
          { path: resolved, tags: [], domain: "music", scanned: false },
        ]);
      }
    } catch (e) {
      console.error("browse error:", e);
    }
  }

  function removeMusicDir(path: string) {
    setMusicDirs(musicDirs().filter((d) => d.path !== path));
  }

  function updateMusicDirTags(path: string, tagsStr: string) {
    const tags = tagsStr
      .split(",")
      .map((t) => t.trim())
      .filter((t) => t.length > 0);
    setMusicDirs(musicDirs().map((d) => (d.path === path ? { ...d, tags } : d)));
  }

  function updateMusicDirPath(oldPath: string, newPath: string) {
    const trimmed = newPath.trim();
    if (!trimmed || trimmed === oldPath) return;
    setMusicDirs(musicDirs().map((d) => (d.path === oldPath ? { ...d, path: trimmed } : d)));
  }

  function updateMusicDirDomain(path: string, domain: "music" | "video" | "both") {
    setMusicDirs(musicDirs().map((d) => (d.path === path ? { ...d, domain } : d)));
  }

  async function scanMusicDirs() {
    setScanning(true);
    setError("");

    try {
      for (const dir of musicDirs()) {
        if (!dir.scanned) {
          await invoke<ScanResult>("scan_directory", {
            path: dir.path,
            tags: dir.tags,
            domain: dir.domain,
          });
          setMusicDirs(musicDirs().map((d) => (d.path === dir.path ? { ...d, scanned: true } : d)));
        }
      }
      setStep("done");
    } catch (e) {
      setError(String(e));
    } finally {
      setScanning(false);
    }
  }

  async function finishSetup() {
    if (loading()) return;
    setLoading(true);
    setError("");
    try {
      // generate remote slug from server name (matches spume's remoteManager.ts generateSlug)
      const remoteSlug = serverName()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "");

      // open the main window before closing the wizard
      const configPath = configPathFor(dataDir());
      await invoke("close_setup_wizard", {
        configPath,
        route: `/${remoteSlug}/songs`,
      });
    } catch (e) {
      console.error("finish error:", e);
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }

  function skipMusicStep() {
    setStep("done");
  }

  return (
    <div class="view-content">
      {/* welcome */}
      <Show when={step() === "welcome"}>
        <div class="step">
          <h1>welcome to freqhole</h1>

          <p style={{ "margin-bottom": "1rem", color: "#a1a1aa" }}>this wizard will help you:</p>
          <ul class="list">
            <li>configure freqhole</li>
            <li>set up a new database</li>
            <li>create a local admin account</li>
            <li>import some music</li>
          </ul>

          {/* dependency check section */}
          <div
            style={{
              "margin-top": "1.5rem",
              padding: "1rem",
              background: "#27272a",
              "border-radius": "0.5rem",
            }}
          >
            <h3
              style={{
                margin: "0 0 0.75rem 0",
                "font-size": "0.9rem",
                color: "#a1a1aa",
              }}
            >
              system requirements
            </h3>

            <Show when={depCheckLoading()}>
              <p style={{ color: "#71717a", "font-size": "0.875rem" }}>checking dependencies...</p>
            </Show>

            <Show when={!depCheckLoading() && depCheck()}>
              <div style={{ "font-size": "0.875rem" }}>
                {/* ffmpeg status */}
                <div
                  style={{
                    display: "flex",
                    "align-items": "center",
                    gap: "0.5rem",
                    "margin-bottom": "0.5rem",
                    "min-width": 0,
                  }}
                >
                  <span
                    style={{
                      color: depCheck()!.ffmpeg_installed ? "#4ade80" : "#f87171",
                      "flex-shrink": 0,
                    }}
                  >
                    {depCheck()!.ffmpeg_installed ? "✓" : "✕"}
                  </span>
                  <span style={{ "flex-shrink": 0 }}>ffmpeg</span>
                  <Show when={depCheck()!.ffmpeg_installed}>
                    <span
                      title={depCheck()!.ffmpeg_path ?? undefined}
                      style={{
                        color: "#71717a",
                        "font-size": "0.75rem",
                        overflow: "hidden",
                        "text-overflow": "ellipsis",
                        "white-space": "nowrap",
                        "min-width": 0,
                      }}
                    >
                      ({depCheck()!.ffmpeg_path})
                    </span>
                  </Show>
                  <Show when={!depCheck()!.ffmpeg_installed}>
                    <span style={{ color: "#f87171", "flex-shrink": 0 }}>(required)</span>
                  </Show>
                </div>

                {/* yt-dlp status */}
                <div
                  style={{
                    display: "flex",
                    "align-items": "center",
                    gap: "0.5rem",
                    "min-width": 0,
                  }}
                >
                  <span
                    style={{
                      color: depCheck()!.ytdlp_installed ? "#4ade80" : "#fbbf24",
                      "flex-shrink": 0,
                    }}
                  >
                    {depCheck()!.ytdlp_installed ? "✓" : "○"}
                  </span>
                  <span style={{ "flex-shrink": 0 }}>yt-dlp</span>
                  <Show when={depCheck()!.ytdlp_installed}>
                    <span
                      title={depCheck()!.ytdlp_path ?? undefined}
                      style={{
                        color: "#71717a",
                        "font-size": "0.75rem",
                        overflow: "hidden",
                        "text-overflow": "ellipsis",
                        "white-space": "nowrap",
                        "min-width": 0,
                      }}
                    >
                      ({depCheck()!.ytdlp_path})
                    </span>
                  </Show>
                  <Show when={!depCheck()!.ytdlp_installed}>
                    <span style={{ color: "#fbbf24", "flex-shrink": 0 }}>(optional)</span>
                  </Show>
                </div>

                {/* info if ffmpeg missing */}
                <Show when={!depCheck()!.ffmpeg_installed}>
                  <div
                    style={{
                      "margin-top": "1rem",
                      padding: "0.75rem",
                      background: "#422006",
                      "border-radius": "0.375rem",
                      color: "#fef3c7",
                    }}
                  >
                    <strong>ffmpeg not found</strong>
                    <p
                      style={{
                        margin: "0.5rem 0 0 0",
                        "font-size": "0.8125rem",
                      }}
                    >
                      audio transcoding requires ffmpeg. on macOS: <code>brew install ffmpeg</code>
                    </p>
                  </div>
                </Show>

                {/* info if yt-dlp missing */}
                <Show when={!depCheck()!.ytdlp_installed}>
                  <div
                    style={{
                      "margin-top": "1rem",
                      padding: "0.75rem",
                      background: "#422006",
                      "border-radius": "0.375rem",
                      color: "#fef3c7",
                    }}
                  >
                    <strong>yt-dlp not found</strong>
                    <p
                      style={{
                        margin: "0.5rem 0 0 0",
                        "font-size": "0.8125rem",
                      }}
                    >
                      URL downloading requires yt-dlp.{" "}
                      <a
                        href="https://github.com/yt-dlp/yt-dlp/wiki/Installation"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        see yt-dlp installation docs for more info.
                      </a>
                    </p>
                  </div>
                </Show>
              </div>
            </Show>
          </div>

          <div class="button-row">
            <button class="primary" onClick={() => setStep("config")} disabled={depCheckLoading()}>
              get started
            </button>
          </div>
        </div>
      </Show>

      {/* config */}
      <Show when={step() === "config"}>
        <div class="step">
          <h1>server configuration</h1>
          <p class="subtitle">configure your freqhole server.</p>

          <div class="form-group">
            <label for="server-name">server name</label>
            <input
              type="text"
              id="server-name"
              value={serverName()}
              onInput={(e) => {
                serverNameEdited = true;
                setServerName(e.currentTarget.value);
              }}
              placeholder="server name"
            />
            <p class="hint">a friendly name for your server.</p>
          </div>

          <div class="form-group">
            <label for="server-image">server icon (optional)</label>
            <div class="input-with-button">
              <input
                type="text"
                id="server-image"
                value={serverImage() || ""}
                onInput={(e) => setServerImage(e.currentTarget.value || null)}
                placeholder="no icon selected"
                readOnly
              />
              <button type="button" class="browse-btn" onClick={browseImage}>
                browse
              </button>
              <Show when={serverImage()}>
                <button
                  type="button"
                  class="browse-btn"
                  onClick={() => setServerImage(null)}
                  title="clear"
                >
                  ✕
                </button>
              </Show>
            </div>
            <p class="hint">displayed in remote clients to identify your server.</p>
          </div>

          <div class="form-group">
            <label for="fetch-music-dir">fetched media storage directory</label>
            <div class="input-with-button">
              <input
                type="text"
                id="fetch-music-dir"
                value={fetchMusicDir()}
                onInput={(e) => setFetchMusicDir(e.currentTarget.value)}
                placeholder="/path/to/music"
                readOnly={isFlatpak()}
              />
              <button type="button" class="browse-btn" onClick={browseFetchMusicDir}>
                browse
              </button>
            </div>
            <p class="hint">
              {isFlatpak()
                ? "under flatpak, only folders chosen via 'browse' are writable - use the button above."
                : "where fetched music and video filez are stored."}
            </p>
          </div>

          {/* federation options */}
          <div class="form-group">
            <label class="checkbox-toggle">
              <input
                type="checkbox"
                checked={federationEnabled()}
                onChange={(e) => setFederationEnabled(e.currentTarget.checked)}
              />
              <span class="checkbox-box">
                <svg viewBox="0 0 14 14">
                  <polyline points="2.5 7 5.5 10 11.5 4" />
                </svg>
              </span>
              <span class="checkbox-content">
                <span class="checkbox-label">enable P2P federation</span>
                <span class="checkbox-hint">
                  connect with other freqhole servers over encrypted P2P network.
                </span>
              </span>
            </label>
          </div>

          <Show when={federationEnabled()}>
            <div class="form-group" style={{ "margin-left": "1.5rem" }}>
              <label class="checkbox-toggle">
                <input
                  type="checkbox"
                  checked={knockingEnabled()}
                  onChange={(e) => setKnockingEnabled(e.currentTarget.checked)}
                />
                <span class="checkbox-box">
                  <svg viewBox="0 0 14 14">
                    <polyline points="2.5 7 5.5 10 11.5 4" />
                  </svg>
                </span>
                <span class="checkbox-content">
                  <span class="checkbox-label">allow unknown peers to knock</span>
                  <span class="checkbox-hint">
                    let unknown users request access to your server. you can approve/reject them
                    later.
                  </span>
                </span>
              </label>
            </div>
            <div class="form-group" style={{ "margin-left": "1.5rem" }}>
              <label class="checkbox-toggle">
                <input
                  type="checkbox"
                  checked={remoteAdminEnabled()}
                  onChange={(e) => setRemoteAdminEnabled(e.currentTarget.checked)}
                />
                <span class="checkbox-box">
                  <svg viewBox="0 0 14 14">
                    <polyline points="2.5 7 5.5 10 11.5 4" />
                  </svg>
                </span>
                <span class="checkbox-content">
                  <span class="checkbox-label">enable remote admin over P2P</span>
                  <span class="checkbox-hint">
                    allow admin control channels over federation transport.
                  </span>
                </span>
              </label>
            </div>
          </Show>

          <div class="form-group">
            <label class="checkbox-toggle">
              <input
                type="checkbox"
                checked={radioEnabled()}
                onChange={(e) => setRadioEnabled(e.currentTarget.checked)}
              />
              <span class="checkbox-box">
                <svg viewBox="0 0 14 14">
                  <polyline points="2.5 7 5.5 10 11.5 4" />
                </svg>
              </span>
              <span class="checkbox-content">
                <span class="checkbox-label">enable radio</span>
                <span class="checkbox-hint">enable radio routes and playback services.</span>
              </span>
            </label>
          </div>

          <div class="form-group">
            <label class="checkbox-toggle">
              <input
                type="checkbox"
                checked={fetchMusicEnabled()}
                onChange={(e) => setFetchMusicEnabled(e.currentTarget.checked)}
              />
              <span class="checkbox-box">
                <svg viewBox="0 0 14 14">
                  <polyline points="2.5 7 5.5 10 11.5 4" />
                </svg>
              </span>
              <span class="checkbox-content">
                <span class="checkbox-label">enable fetch (music + video)</span>
                <span class="checkbox-hint">
                  controls [server.fetch_music] and [server.fetch_video].enabled in config.
                </span>
              </span>
            </label>
          </div>

          <div class="form-group">
            <label class="checkbox-toggle">
              <input
                type="checkbox"
                checked={controlSocketEnabled()}
                onChange={(e) => setControlSocketEnabled(e.currentTarget.checked)}
              />
              <span class="checkbox-box">
                <svg viewBox="0 0 14 14">
                  <polyline points="2.5 7 5.5 10 11.5 4" />
                </svg>
              </span>
              <span class="checkbox-content">
                <span class="checkbox-label">enable control socket</span>
                <span class="checkbox-hint">
                  allow local OLED/buttons and scripts to control playback through a unix socket.
                  no network access; leave off if not needed.
                </span>
              </span>
            </label>
          </div>

          {/* advanced toggle */}
          <button
            type="button"
            class="advanced-toggle"
            onClick={() => setShowAdvanced(!showAdvanced())}
          >
            {showAdvanced() ? "▼" : "▶"} advanced options
          </button>

          <Show when={showAdvanced()}>
            <div class="advanced-options">
              <div class="form-group">
                <label for="data-dir">data directory</label>
                <div class="input-with-button">
                  <input
                    type="text"
                    id="data-dir"
                    value={dataDir()}
                    onInput={(e) => changeDataDir(e.currentTarget.value)}
                    onBlur={(e) => {
                      if (inspectedDir() !== e.currentTarget.value) {
                        void inspectDirectory(e.currentTarget.value);
                      }
                    }}
                    placeholder="/path/to/freqhole/data"
                    readOnly={isFlatpak()}
                  />
                  <button type="button" class="browse-btn" onClick={browseDir}>
                    browse
                  </button>
                </div>
                <p class="hint">
                  {isFlatpak()
                    ? "under flatpak, only folders chosen via 'browse' are writable - use the button above."
                    : "where database, cache, config, and miscellaneous filez are stored."}
                </p>
              </div>
            </div>
          </Show>

          <Show when={inspecting()}>
            <p class="hint">checking data directory...</p>
          </Show>

          <Show when={existingReport()}>
            {(report) => (
              <section class="form-group" role="alert">
                <p>
                  a freqhole library already exists here ({report().grimoire_db?.users ?? "unavailable"} users,
                  {" "}{report().grimoire_db?.songs ?? "unavailable"} songs, node identity key{" "}
                  {report().identity_key ? "present" : "not present"}). continuing will open and
                  upgrade it. to start a separate library, go back and pick a different folder.
                  a different folder creates a new library, identity and access. type the folder path
                  to confirm.
                </p>
                <ul>
                  <Show when={report().config_file}><li>config file</li></Show>
                  <Show when={report().grimoire_db}><li>grimoire.db</li></Show>
                  <Show when={report().haruspex_db}><li>haruspex.db</li></Show>
                  <Show when={report().reliquary_db}><li>reliquary.db</li></Show>
                  <Show when={report().blob_storage}><li>freqhole-blobz/</li></Show>
                  <For each={report().backups}>{(backup) => <li>backup: {backup}</li>}</For>
                </ul>
                <p>{report().backup_exclusion}</p>
                <label for="existing-data-confirmation">
                  type {report().canonical_data_dir} to confirm
                </label>
                <input
                  id="existing-data-confirmation"
                  type="text"
                  value={confirmation()}
                  onInput={(e) => setConfirmation(e.currentTarget.value)}
                />
              </section>
            )}
          </Show>

          <div class="button-row">
            <Show when={existingReport()} fallback={
              <button class="secondary" onClick={() => setStep("welcome")}>back</button>
            }>
              <button class="secondary" onClick={() => {
                setShowAdvanced(true);
                document.getElementById("data-dir")?.focus();
              }}>
                choose a different directory
              </button>
            </Show>
            <button
              class="primary"
              onClick={runSetup}
              disabled={!canRunSetup()}
            >
              {loading() ? "setting up..." : existingReport() ? "use existing data" : "run setup"}
            </button>
          </div>

          <Show when={error()}>
            <p class="error">{error()}</p>
          </Show>
          <Show when={error() && !dirReport() && dataDir()}>
            <button class="secondary" onClick={() => void inspectDirectory(dataDir())}>
              check directory again
            </button>
          </Show>
        </div>
      </Show>

      {/* running setup */}
      <Show when={step() === "running"}>
        <div class="step">
          <h1>setting up</h1>
          <p class="subtitle">initializing your freqhole instance...</p>

          <div class="loading">
            <div class="spinner" />
            <span>creating config and database...</span>
          </div>
        </div>
      </Show>

      {/* admin user */}
      <Show when={step() === "admin"}>
        <div class="step">
          <h1>create admin account</h1>
          <p class="subtitle">create an administrator account to manage your server.</p>

          <div class="form-group">
            <label for="username">admin username</label>
            <input
              type="text"
              id="username"
              placeholder="admin"
              value={username()}
              onInput={(e) => setUsername(e.currentTarget.value)}
            />
            <p class="hint">
              choose a username for your admin account. this account will have full access to manage
              your server.
            </p>
          </div>

          <div class="button-row">
            <button class="primary" onClick={createAdmin} disabled={loading()}>
              {loading() ? "creating..." : "create admin"}
            </button>
          </div>

          <Show when={error()}>
            <p class="error">{error()}</p>
          </Show>
        </div>
      </Show>

      {/* preferences */}
      <Show when={step() === "preferences"}>
        <div class="step">
          <h1>preferences</h1>
          <p class="subtitle">
            a few optional settings to tune how freqhole looks and feels. you can always change
            these later from settings.
          </p>

          <AdvancedPreferencesToggles />

          <div class="button-row">
            <button class="primary" onClick={() => setStep("music")}>
              continue
            </button>
          </div>
        </div>
      </Show>

      {/* music */}
      <Show when={step() === "music"}>
        <div class="step">
          <h1>add your music</h1>
          <p class="subtitle">optionally add directories to scan for music filez.</p>

          <div class="directory-list" style={{ margin: "1.5rem 0" }}>
            <Show when={musicDirs().length === 0}>
              <p class="empty">no directories added yet</p>
            </Show>
            <For each={musicDirs()}>
              {(dir) => (
                <div class="directory-item">
                  <div class="directory-info">
                    <input
                      type="text"
                      class="directory-path-input"
                      value={dir.path}
                      onBlur={(e) => updateMusicDirPath(dir.path, e.currentTarget.value)}
                      disabled={dir.scanned}
                    />
                    <Show when={dir.scanned}>
                      <span class="directory-meta">queued for scan</span>
                    </Show>
                    <div
                      class="domain-toggle-row"
                      style={{ display: "flex", gap: "1rem", margin: "0.4rem 0" }}
                    >
                      <label>
                        <input
                          type="radio"
                          name={`domain-${dir.path}`}
                          checked={dir.domain === "music"}
                          disabled={dir.scanned}
                          onChange={() => updateMusicDirDomain(dir.path, "music")}
                        />{" "}
                        music
                      </label>
                      <label>
                        <input
                          type="radio"
                          name={`domain-${dir.path}`}
                          checked={dir.domain === "video"}
                          disabled={dir.scanned}
                          onChange={() => updateMusicDirDomain(dir.path, "video")}
                        />{" "}
                        video
                      </label>
                      <label>
                        <input
                          type="radio"
                          name={`domain-${dir.path}`}
                          checked={dir.domain === "both"}
                          disabled={dir.scanned}
                          onChange={() => updateMusicDirDomain(dir.path, "both")}
                        />{" "}
                        both
                      </label>
                    </div>
                    <div class="tag-input-row">
                      <input
                        type="text"
                        class="tag-input"
                        placeholder="optional tags (comma-separated)"
                        value={dir.tags.join(", ")}
                        onBlur={(e) => updateMusicDirTags(dir.path, e.currentTarget.value)}
                        disabled={dir.scanned}
                      />
                    </div>
                  </div>
                  <button class="secondary small" onClick={() => removeMusicDir(dir.path)}>
                    remove
                  </button>
                </div>
              )}
            </For>
          </div>

          <div class="button-row">
            <button class="secondary" onClick={addMusicDir}>
              add directory
            </button>
          </div>

          <Show when={error()}>
            <p class="error">{error()}</p>
          </Show>

          <div class="button-row" style={{ "margin-top": "2rem" }}>
            <button class="secondary" onClick={skipMusicStep}>
              skip for now
            </button>
            <button
              class="primary"
              onClick={scanMusicDirs}
              disabled={scanning() || musicDirs().length === 0}
            >
              {scanning() ? "scanning..." : "scan & continue"}
            </button>
          </div>
        </div>
      </Show>

      {/* done */}
      <Show when={step() === "done"}>
        <div class="step" style={{ "text-align": "center" }}>
          <div class="success-icon">✓</div>
          <h1>all set!</h1>
          <p class="subtitle">your freqhole server is ready to go.</p>

          {/* job progress display */}
          <Show when={jobProgress() && !jobsComplete()}>
            <div
              class="job-progress"
              style={{
                background: "rgba(236, 72, 153, 0.1)",
                border: "1px solid rgba(236, 72, 153, 0.3)",
                "border-radius": "8px",
                padding: "1rem",
                "margin-bottom": "1.5rem",
                "text-align": "left",
              }}
            >
              <div
                style={{
                  display: "flex",
                  "align-items": "center",
                  gap: "0.5rem",
                  "margin-bottom": "0.5rem",
                }}
              >
                <span class="spinner" />
                <span style={{ color: "#ec4899", "font-weight": "500" }}>
                  importing {jobProgress()?.domain === "video" ? "video" : "music"}
                  <span class="dots-animation" />
                </span>
              </div>
              <div style={{ color: "#a1a1aa", "font-size": "0.875rem" }}>
                <Show when={jobProgress()?.directory}>
                  <div style={{ "margin-bottom": "0.25rem" }}>
                    {directoryDisplayName(jobProgress()!.directory)}
                  </div>
                </Show>
                <div>
                  {jobProgress()?.songsAdded}{" "}
                  {jobProgress()?.domain === "video" ? "videos" : "songs"} added •{" "}
                  {jobProgress()?.jobsPending} of {jobProgress()?.jobsTotal} remaining
                </div>
              </div>
            </div>
          </Show>

          <Show when={jobsComplete()}>
            <div
              style={{
                background: "rgba(34, 197, 94, 0.1)",
                border: "1px solid rgba(34, 197, 94, 0.3)",
                "border-radius": "8px",
                padding: "1rem",
                "margin-bottom": "1.5rem",
                color: "#22c55e",
              }}
            >
              import complete! {jobProgress()?.songsAdded}{" "}
              {jobProgress()?.domain === "video" ? "videos" : "songs"} added.
            </div>
          </Show>

          <Show when={!jobProgress() && !jobsComplete()}>
            <p style={{ color: "#a1a1aa", "margin-bottom": "1.5rem" }}>
              the server will start automatically. you can control it from the menu bar icon.
            </p>
          </Show>

          <div class="button-row" style={{ "justify-content": "center" }}>
            <button class="primary" onClick={finishSetup} disabled={loading()}>
              {loading() ? "launching..." : "launch freqhole"}
            </button>
          </div>
          <Show when={error()}>
            <p class="error">{error()}</p>
          </Show>
        </div>
      </Show>
    </div>
  );
}
