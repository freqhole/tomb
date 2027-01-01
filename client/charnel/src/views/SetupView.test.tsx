// @vitest-environment jsdom

import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import SetupView from "./SetupView";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
  Channel: class { onmessage = null; },
}));
vi.mock("@solidjs/router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

let dispose: (() => void) | undefined;
let host: HTMLDivElement;
const emptyReport = {
  canonical_data_dir: "/data",
  config_file: false,
  grimoire_db: null,
  haruspex_db: false,
  reliquary_db: false,
  identity_key: false,
  blob_storage: false,
  backups: [],
  backup_exclusion: "backups do not include media files or blob storage",
};
const existingReport = {
  ...emptyReport,
  grimoire_db: { users: 2, songs: 3, highest_migration: 5, counts_unavailable: false },
  haruspex_db: true,
  identity_key: true,
  backups: ["/data/backups"],
};

afterEach(() => {
  dispose?.();
  host?.remove();
  vi.restoreAllMocks();
  mocks.invoke.mockReset();
});

async function mount(
  hostname: Promise<string>,
  selectedDataDir?: string,
  report: typeof emptyReport | typeof existingReport = emptyReport,
  configPath?: string,
) {
  mocks.invoke.mockImplementation(async (command: string) => {
    switch (command) {
      case "get_default_server_name": return hostname;
      case "check_dependencies": return { can_proceed: true };
      case "is_flatpak": return false;
      case "get_default_data_dir": return "/data";
      case "get_os_username": return "pi";
      case "check_setup_status": return {
        needs_setup: true, data_dir: selectedDataDir, config_path: configPath,
      };
      case "inspect_setup_dir": return report;
      default: return null;
    }
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <SetupView />, host);
  for (let i = 0; i < 40; i++) await Promise.resolve();
  [...host.querySelectorAll("button")]
    .find((button) => button.textContent?.trim() === "get started")!.click();
  return host.querySelector<HTMLInputElement>("#server-name")!;
}

describe("setup server name", () => {
  it("uses the selected fresh data folder instead of the app default", async () => {
    await mount(Promise.resolve("music-pi"), "/selected/fresh");
    mocks.invoke.mockResolvedValue({ success: true });
    [...host.querySelectorAll("button")]
      .find((button) => button.textContent?.trim() === "run setup")!.click();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(mocks.invoke).toHaveBeenCalledWith("run_setup_core", expect.objectContaining({
      configPath: "/selected/fresh/freqhole-config.toml",
      dataDir: "/selected/fresh",
      fetchMusicDir: "/selected/fresh/fetch",
    }));
  });

  describe("existing data confirmation", () => {
    it("allows an empty directory without a confirmation panel", async () => {
      await mount(Promise.resolve("music-pi"));
      expect(host.querySelector("#existing-data-confirmation")).toBeNull();
      const button = [...host.querySelectorAll("button")]
        .find((item) => item.textContent?.trim() === "run setup")!;
      expect(button.disabled).toBe(false);
      expect(mocks.invoke).toHaveBeenCalledWith("inspect_setup_dir", {
        configPath: "/data/freqhole-config.toml",
        dataDir: "/data",
      });
    });

    it("inspects and uses the existing config path for its selected directory", async () => {
      await mount(Promise.resolve("music-pi"), "/data", existingReport, "/config/freqhole.toml");
      expect(mocks.invoke).toHaveBeenCalledWith("inspect_setup_dir", {
        configPath: "/config/freqhole.toml", dataDir: "/data",
      });
      const input = host.querySelector<HTMLInputElement>("#existing-data-confirmation")!;
      input.value = "/data";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      mocks.invoke.mockResolvedValue({ success: true });
      [...host.querySelectorAll("button")]
        .find((item) => item.textContent?.trim() === "use existing data")!.click();
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(mocks.invoke).toHaveBeenCalledWith("run_setup_core", expect.objectContaining({
        configPath: "/config/freqhole.toml", existingDataConfirmation: "/data",
      }));
    });

    it("blocks existing data until the exact path is typed and submits it", async () => {
      await mount(Promise.resolve("music-pi"), undefined, existingReport);
      expect(host.textContent).toContain("2 users");
      expect(host.textContent).toContain("3 songs");
      expect(host.textContent).toContain("node identity key present");
      expect(host.textContent).toContain("haruspex.db");
      expect(host.textContent).toContain("/data/backups");
      expect(host.textContent).toContain(emptyReport.backup_exclusion);
      const button = [...host.querySelectorAll("button")]
        .find((item) => item.textContent?.trim() === "use existing data")!;
      const input = host.querySelector<HTMLInputElement>("#existing-data-confirmation")!;
      expect(button.disabled).toBe(true);
      input.value = "/wrong";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      expect(button.disabled).toBe(true);
      input.value = "/data";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      expect(button.disabled).toBe(false);
      mocks.invoke.mockResolvedValue({ success: true });
      button.click();
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(mocks.invoke).toHaveBeenCalledWith("run_setup_core", expect.objectContaining({
        existingDataConfirmation: "/data",
      }));
    });

    it("shows a new blocking panel when setup discovers existing data", async () => {
      await mount(Promise.resolve("music-pi"));
      mocks.invoke.mockResolvedValue({
        success: false,
        errors: ["existing data found"],
        error: { error_type: "existing_data_found", detail: "existing data found", details: existingReport },
      });
      [...host.querySelectorAll("button")]
        .find((item) => item.textContent?.trim() === "run setup")!.click();
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(host.querySelector("#existing-data-confirmation")).not.toBeNull();
      const button = [...host.querySelectorAll("button")]
        .find((item) => item.textContent?.trim() === "use existing data")!;
      expect(button.disabled).toBe(true);
    });

    it("lets the user choose a different directory and clears the old confirmation", async () => {
      await mount(Promise.resolve("music-pi"), undefined, existingReport);
      const confirmation = host.querySelector<HTMLInputElement>("#existing-data-confirmation")!;
      confirmation.value = "/data";
      confirmation.dispatchEvent(new Event("input", { bubbles: true }));
      [...host.querySelectorAll("button")]
        .find((item) => item.textContent?.trim() === "choose a different directory")!.click();
      const input = host.querySelector<HTMLInputElement>("#data-dir")!;
      input.value = "/other";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      expect(host.querySelector("#existing-data-confirmation")).toBeNull();
      const button = [...host.querySelectorAll("button")]
        .find((item) => item.textContent?.trim() === "run setup")!;
      expect(button.disabled).toBe(true);
    });

    it("checks a changed directory on blur and ignores an older response", async () => {
      await mount(Promise.resolve("music-pi"));
      let resolveFirst!: (report: typeof existingReport) => void;
      const first = new Promise<typeof existingReport>((resolve) => { resolveFirst = resolve; });
      mocks.invoke.mockImplementation(async (command: string, args: { dataDir?: string }) => {
        if (command === "inspect_setup_dir") {
          return args.dataDir === "/first" ? first : { ...emptyReport, canonical_data_dir: "/second" };
        }
        return null;
      });
      [...host.querySelectorAll("button")]
        .find((item) => item.textContent?.includes("advanced options"))!.click();
      const input = host.querySelector<HTMLInputElement>("#data-dir")!;
      const button = [...host.querySelectorAll("button")]
        .find((item) => item.textContent?.trim() === "run setup")!;
      input.value = "/first";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      expect(button.disabled).toBe(true);
      expect(mocks.invoke).not.toHaveBeenCalledWith("inspect_setup_dir", expect.objectContaining({ dataDir: "/first" }));
      input.dispatchEvent(new Event("blur"));
      input.value = "/second";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("blur"));
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(button.disabled).toBe(false);
      resolveFirst(existingReport);
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(host.querySelector("#existing-data-confirmation")).toBeNull();
      expect(button.disabled).toBe(false);
    });

    it("blocks setup when inspection fails and permits a retry", async () => {
      await mount(Promise.resolve("music-pi"));
      mocks.invoke.mockRejectedValueOnce(new Error("inspection failed"));
      [...host.querySelectorAll("button")]
        .find((item) => item.textContent?.includes("advanced options"))!.click();
      const input = host.querySelector<HTMLInputElement>("#data-dir")!;
      input.value = "/other";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("blur"));
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(host.textContent).toContain("inspection failed");
      const button = [...host.querySelectorAll("button")]
        .find((item) => item.textContent?.trim() === "run setup")!;
      expect(button.disabled).toBe(true);
      mocks.invoke.mockResolvedValueOnce({ ...emptyReport, canonical_data_dir: "/other" });
      [...host.querySelectorAll("button")]
        .find((item) => item.textContent?.trim() === "check directory again")!.click();
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(button.disabled).toBe(false);
    });

    it("shows the pending storage move message without a confirmation panel", async () => {
      await mount(Promise.resolve("music-pi"));
      mocks.invoke.mockResolvedValue({
        success: false,
        errors: ["pending move"],
        error: { error_type: "setup_pending_storage_move", detail: "resume or cancel the move", details: null },
      });
      [...host.querySelectorAll("button")]
        .find((item) => item.textContent?.trim() === "run setup")!.click();
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(host.textContent).toContain("resume or cancel the move");
      expect(host.querySelector("#existing-data-confirmation")).toBeNull();
    });
  });
  it("suggests the system hostname and lets the user change it", async () => {
    const input = await mount(Promise.resolve("music-pi"));
    expect(input.value).toBe("music-pi");
    input.value = "my library";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(input.value).toBe("my library");
  });

  describe("setup feature defaults", () => {
    for (const enabled of [true, false]) {
      it(`submits federation, remote admin and radio ${enabled ? "enabled by default" : "disabled when deselected"}`, async () => {
        await mount(Promise.resolve("music-pi"));
        for (const text of ["enable remote admin over P2P", "enable radio", "enable P2P federation"]) {
          const label = [...host.querySelectorAll("label")]
            .find((item) => item.querySelector(".checkbox-label")?.textContent === text)!;
          const checkbox = label.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
          expect(checkbox.checked).toBe(true);
          if (!enabled) checkbox.click();
        }
        mocks.invoke.mockResolvedValue({ success: true });
        [...host.querySelectorAll("button")]
          .find((button) => button.textContent?.trim() === "run setup")!.click();
        for (let i = 0; i < 20; i++) await Promise.resolve();
        expect(mocks.invoke).toHaveBeenCalledWith("run_setup_core", expect.objectContaining({
          federationEnabled: enabled,
          remoteAdminEnabled: enabled,
          radioEnabled: enabled,
        }));
      });
    }
  });

  it("does not overwrite typing when the hostname arrives late", async () => {
    let resolve!: (name: string) => void;
    const hostname = new Promise<string>((done) => { resolve = done; });
    const input = await mount(hostname);
    input.value = "custom name";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    resolve("music-pi");
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(input.value).toBe("custom name");
  });

  it("logs a lookup failure and retains an editable fallback", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const input = await mount(Promise.reject(new Error("lookup failed")));
    expect(input.value).toBe("freqhole");
    expect(log).toHaveBeenCalledWith(
      "could not get the default server name:", expect.any(Error),
    );
  });
});
