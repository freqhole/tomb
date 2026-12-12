// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdminTargetInfo } from "../admin/context";
import LibraryView from "./LibraryView";
import { JobsProvider } from "../jobs";

interface Frame {
  kind: string;
  evt?: unknown;
  reason?: unknown;
}

const bridge = vi.hoisted(() => ({
  invoke: vi.fn(),
  channels: [] as { onmessage: (frame: Frame) => void }[],
}));
const scope = vi.hoisted(() => ({
  current: undefined as undefined | (() => AdminTargetInfo),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: bridge.invoke,
  Channel: class {
    onmessage = (_frame: Frame) => {};
    constructor() {
      bridge.channels.push(this);
    }
  },
}));
vi.mock("../components/BlobReferenceMaintenance", () => ({ default: () => null }));
vi.mock("../components/LibraryDiskPicker", () => ({ default: () => null }));
vi.mock("../admin/context", () => ({
  useAdminTransport: () => ({
    current: () => scope.current!(),
    isRemote: () => scope.current!().kind === "remote",
    dispatch: (command: string, args: unknown) =>
      bridge.invoke("admin_dispatch", { command, args, target: scope.current!() }),
    dispatchOrThrow: async (command: string, args: unknown) =>
      (await bridge.invoke("admin_dispatch", { command, args, target: scope.current!() })).data,
  }),
}));

let dispose: (() => void) | undefined;
let host: HTMLDivElement;
let snapshot: Promise<unknown>;
let enqueue: Promise<unknown>;
let scanReply: Promise<unknown>;
let scanStatus: Promise<unknown>;
let confirmDomain: boolean;
const remote: AdminTargetInfo = { kind: "remote", label: "Pi", peerAddr: "peer" };
const scanDir = {
  id: "video-dir",
  path: "/library/video",
  file_count: 12,
  last_scanned_at: 0,
  tags: ["video"],
};
type TestDirectory = typeof scanDir & { domain?: "both" | "music" | "video" };
const source = {
  id: "video-source",
  label: "video disk",
  last_known_path: scanDir.path,
  domain: "video",
};

async function settle() {
  for (let i = 0; i < 60; i++) await Promise.resolve();
}

afterEach(async () => {
  dispose?.();
  await settle();
  host?.remove();
  bridge.invoke.mockReset();
  bridge.channels.length = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function mount(
  target = remote,
  directories: TestDirectory[] = [],
  sources: (typeof source)[] = [],
) {
  confirmDomain = true;
  snapshot = Promise.resolve([{ job_id: "poster", status: "running", last_message: "starting" }]);
  enqueue = Promise.resolve({
    success: true,
    message: "queued",
    data: { id: "poster", job_type: "RegenerateVideoPosters" },
  });
  scanReply = Promise.resolve({
    success: true,
    session_id: "scan-session",
    files_discovered: 0,
    jobs_created: 0,
    message: "created 0 import job(s)",
  });
  scanStatus = Promise.resolve({
    pending: 0,
    running: 1,
    completed: 0,
    failed: 0,
    total: 1,
  });
  bridge.invoke.mockImplementation(async (command, payload) => {
    if (command === "jobs_events_subscribe") return "subscription";
    if (command === "jobs_events_snapshot") return payload.filter?.job_ids ? snapshot : [];
    if (command !== "admin_dispatch") return null;
    if (payload.command === "library_validate_path") {
      return {
        success: true,
        data: { path: payload.args.path, exists: true, is_dir: true, is_readable: true },
      };
    }
    if (payload.command === "library_move_directory") {
      const args = payload.args;
      if (!args.dry_run && confirmDomain) {
        const index = directories.findIndex((directory) => directory.path === args.old_path);
        if (index >= 0) {
          directories.splice(index, 1, {
            ...directories[index]!,
            path: args.new_path,
            domain: args.domain,
          });
        }
      }
      return {
        success: true,
        data: {
          old_path: args.old_path,
          new_path: args.new_path,
          relocated_exact_path: 0,
          relocated_parent: 0,
          relocated_filename: 0,
          dry_run: args.dry_run,
          ...(confirmDomain ? { domain: args.domain } : {}),
        },
      };
    }
    if (
      payload.command === "maintenance_regenerate_library_video_thumbnails" &&
      !payload.args?.dry_run
    ) {
      return enqueue;
    }
    const data =
      payload.command === "library_scan"
        ? await scanReply
        : payload.command === "library_scan_status"
          ? await scanStatus
          : payload.command === "library_list_directories"
            ? [...directories]
            : payload.command === "library_list_sources"
              ? sources
              : payload.command === "library_source_availability" ||
                  payload.command === "library_source_summaries"
                ? []
                : payload.command === "maintenance_reorganize_library_source_dirs"
                  ? { source_music_directory: "", source_video_directory: "" }
                  : payload.command.startsWith("library_list") || payload.command === "jobs_list"
                    ? []
                    : {};
    return { success: true, message: "ok", data };
  });
  const [current, setCurrent] = createSignal(target);
  scope.current = current;
  host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(
    () => (
      <JobsProvider>
        <LibraryView />
      </JobsProvider>
    ),
    host,
  );
  return setCurrent;
}

async function scan() {
  await settle();
  const row = host.querySelector<HTMLElement>(".directory-item")!;
  const button = [...row.querySelectorAll("button")].find(
    (item) => item.textContent?.trim() === "scan",
  )!;
  button.click();
  await settle();
  return row;
}

async function start() {
  await settle();
  for (const input of host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
    if (input.checked) input.click();
  }
  const label = [...host.querySelectorAll("label")].find((item) =>
    item.textContent?.includes("regenerate every existing video poster"),
  );
  label!.querySelector<HTMLInputElement>("input")!.click();
  const button = [...host.querySelectorAll("button")].find(
    (item) => item.textContent?.trim() === "run maintenance tasks",
  );
  expect(button?.disabled).toBe(false);
  button!.click();
  await settle();
}

function emit(evt: unknown) {
  bridge.channels[bridge.channels.length - 1]!.onmessage({ kind: "event", evt });
}

describe("library poster job event flow", () => {
  it("keeps active job progress and waits when a large queue arrives", async () => {
    mount();
    await start();
    for (let i = 0; i < 250; i++) {
      emit({
        kind: "status_changed",
        job_id: `queued-${i}`,
        topic: "RegenerateVideoPosters",
        to: "pending",
      });
    }
    expect(host.textContent).toContain("1 running · 250 pending");
    emit({ kind: "status_changed", job_id: "poster", to: "completed" });
    await settle();
    expect(host.textContent).toContain("job complete: RegenerateVideoPosters");
  });

  it("waits and renders progress for other queued job types without command-specific logic", async () => {
    mount();
    enqueue = Promise.resolve({
      success: true,
      data: { id: "repair", job_type: "RepairLibraryImages" },
    });
    snapshot = Promise.resolve([
      {
        job_id: "repair",
        job_type: "RepairLibraryImages",
        status: "running",
        last_message: "repairing",
      },
    ]);
    await start();
    emit({
      kind: "stage",
      job_id: "repair",
      message: "repairing art",
      details: { checked: 2, total: 3 },
    });
    expect(host.textContent).toContain("2 / 3");
    expect(host.textContent).toContain("repairing art");
    emit({ kind: "status_changed", job_id: "repair", to: "completed" });
    await settle();
    expect(host.textContent).toContain("job complete: RepairLibraryImages");
  });

  it("uses the selected remote channel, streams progress, and never polls the dashboard", async () => {
    mount();
    await start();
    expect(bridge.invoke).toHaveBeenCalledWith(
      "jobs_events_subscribe",
      expect.objectContaining({ targetPeer: "peer" }),
    );
    emit({
      kind: "stage",
      job_id: "poster",
      message: "extracting frame",
      details: { checked: 4, total: 10 },
    });
    expect(host.textContent).toContain("4 / 10");
    expect(host.textContent).toContain("extracting frame");
    emit({ kind: "status_changed", job_id: "poster", to: "completed" });
    await settle();
    expect(host.textContent).toContain("job complete: RegenerateVideoPosters");
    expect(
      bridge.invoke.mock.calls.filter(([command]) => command === "jobs_events_snapshot"),
    ).toHaveLength(2);
    expect(
      bridge.invoke.mock.calls.some(([, payload]) => payload?.command === "jobs_dashboard"),
    ).toBe(false);
  });

  it("does not let a late running snapshot overwrite a newer stage", async () => {
    mount();
    let resolve!: (items: unknown) => void;
    snapshot = new Promise((done) => {
      resolve = done;
    });
    await start();
    emit({
      kind: "stage",
      job_id: "poster",
      message: "new progress",
      details: { checked: 7, total: 10 },
    });
    resolve([{ job_id: "poster", status: "running", last_message: "old progress" }]);
    await settle();
    expect(host.textContent).toContain("7 / 10");
    expect(host.textContent).toContain("new progress");
    emit({ kind: "status_changed", job_id: "poster", to: "completed" });
    await settle();
  });

  it("covers completion before the enqueue reply with one snapshot", async () => {
    mount();
    snapshot = Promise.resolve([{ job_id: "poster", status: "completed", last_message: null }]);
    await start();
    expect(host.textContent).toContain("job complete: RegenerateVideoPosters");
  });

  it("waits for the rich failure event instead of the earlier status transition", async () => {
    mount();
    await start();
    emit({ kind: "status_changed", job_id: "poster", to: "failed" });
    await settle();
    expect(host.textContent).not.toContain("failed: poster job failed");
    emit({ kind: "failed", job_id: "poster", message: "poster disk disconnected" });
    await settle();
    expect(host.textContent).toContain("failed: Error: poster disk disconnected");
  });

  it("reports a stream closure even when it precedes the enqueue reply", async () => {
    mount();
    let resolve!: (reply: unknown) => void;
    enqueue = new Promise((done) => {
      resolve = done;
    });
    await start();
    bridge.channels[bridge.channels.length - 1]!.onmessage({ kind: "closed", reason: "offline" });
    resolve({ success: true, data: { id: "poster", job_type: "RegenerateVideoPosters" } });
    await settle();
    expect(host.textContent).toContain("job progress stream closed");
    expect(host.textContent).not.toContain("job complete: RegenerateVideoPosters");
  });

  it("subscribes locally and replaces the subscription when retargeted", async () => {
    const setCurrent = mount({ kind: "local", label: "local" });
    await settle();
    expect(bridge.invoke).toHaveBeenCalledWith(
      "jobs_events_subscribe",
      expect.objectContaining({ targetPeer: null }),
    );
    setCurrent(remote);
    await start();
    expect(bridge.invoke).toHaveBeenCalledWith("jobs_events_unsubscribe", {
      sessionId: "subscription",
    });
    setCurrent({ ...remote, peerAddr: "other-peer" });
    await settle();
    expect(host.textContent).toContain("admin target changed");
    expect(bridge.invoke).toHaveBeenCalledWith(
      "jobs_events_subscribe",
      expect.objectContaining({ targetPeer: "other-peer" }),
    );
  });
});

describe("remote directory scans", () => {
  it("uses a directory's saved media type for subsequent scans", async () => {
    mount(remote, [{ ...scanDir, domain: "video" }]);
    const row = await scan();
    expect(row.textContent).toContain("12 files · video");
    expect(row.querySelector('[role="status"]')?.textContent).toContain("no video files found");
    expect(bridge.invoke).toHaveBeenCalledWith(
      "admin_dispatch",
      expect.objectContaining({
        command: "library_scan",
        args: expect.objectContaining({ domain: "video" }),
      }),
    );
  });
  it.each(["directory", "source"])(
    "reports empty %s scans inline without polling empty sessions or flashing the list",
    async (kind) => {
      mount(remote, kind === "directory" ? [scanDir] : [], kind === "source" ? [source] : []);
      const row = await scan();
      expect(bridge.invoke).toHaveBeenCalledWith(
        "admin_dispatch",
        expect.objectContaining({
          command: "library_scan",
          args: {
            path: scanDir.path,
            tags: kind === "directory" ? scanDir.tags : [],
            domain: kind === "directory" ? "both" : "video",
            recursive: true,
          },
          target: remote,
        }),
      );
      expect(row.querySelector('[role="status"]')?.textContent).toBe(
        `scan complete: no ${kind === "directory" ? "music or video" : "video"} files found`,
      );
      expect(host.querySelector(".directory-item")).toBe(row);
      expect(
        bridge.invoke.mock.calls.some(([, payload]) => payload?.command === "library_scan_status"),
      ).toBe(false);
      expect(row.querySelector("button")?.disabled).toBe(false);
    },
  );

  it("preserves the remote's explanation when files are unchanged", async () => {
    mount(remote, [scanDir]);
    scanReply = Promise.resolve({
      success: true,
      session_id: "scan-session",
      files_discovered: 12,
      jobs_created: 0,
      message: "nothing new to import: 12 file(s) unchanged or intentionally deleted",
    });
    const row = await scan();
    expect(row.querySelector('[role="status"]')?.textContent).toContain("nothing new to import");
    expect(
      bridge.invoke.mock.calls.some(([, payload]) => payload?.command === "library_scan_status"),
    ).toBe(false);
  });

  describe("directory media-type editing", () => {
    async function edit() {
      await settle();
      const button = [...host.querySelectorAll("button")].find(
        (item) => item.textContent?.trim() === "edit path",
      )!;
      button.click();
      await settle();
      return host.querySelector<HTMLElement>(".modal")!;
    }

    function choose(modal: HTMLElement, domain: "music" | "video" | "both") {
      modal
        .querySelector<HTMLInputElement>(`input[name="move-domain"][value="${domain}"]`)!
        .click();
    }

    function button(modal: HTMLElement, label: string) {
      return [...modal.querySelectorAll("button")].find(
        (item) => item.textContent?.trim() === label,
      )!;
    }

    it("defaults legacy directories to both and disables unchanged saves", async () => {
      mount(remote, [scanDir]);
      const modal = await edit();
      expect(host.querySelector(".directory-meta")?.textContent).toContain("audio & video");
      expect(
        modal.querySelector<HTMLInputElement>('input[name="move-domain"][value="both"]')?.checked,
      ).toBe(true);
      expect(button(modal, "save changes").disabled).toBe(true);
      expect(button(modal, "preview").disabled).toBe(true);
    });

    it("saves media type without path validation or relocation and scans using the saved choice", async () => {
      mount(remote, [scanDir]);
      const modal = await edit();
      choose(modal, "video");
      expect(button(modal, "save changes").disabled).toBe(false);
      button(modal, "save changes").click();
      await settle();
      expect(bridge.invoke).toHaveBeenCalledWith(
        "admin_dispatch",
        expect.objectContaining({
          command: "library_move_directory",
          args: {
            old_path: scanDir.path,
            new_path: scanDir.path,
            domain: "video",
            dry_run: false,
          },
        }),
      );
      expect(host.querySelector(".modal")).toBeNull();
      expect(
        bridge.invoke.mock.calls.some(
          ([, payload]) => payload?.command === "library_validate_path",
        ),
      ).toBe(false);
      expect((await scan()).textContent).toContain("no video files found");
    });

    it("previews path and media-type edits without saving, then saves both", async () => {
      const directories: TestDirectory[] = [{ ...scanDir, domain: "music" }];
      mount(remote, directories);
      const modal = await edit();
      choose(modal, "video");
      const path = [...modal.querySelectorAll<HTMLInputElement>('input[type="text"]')].find(
        (input) => !input.disabled,
      )!;
      path.value = "/library/new-video";
      path.dispatchEvent(new Event("input", { bubbles: true }));
      button(modal, "validate").click();
      await settle();
      button(modal, "preview").click();
      await settle();
      expect(directories[0]).toMatchObject({ path: scanDir.path, domain: "music" });
      expect(bridge.invoke).toHaveBeenCalledWith(
        "admin_dispatch",
        expect.objectContaining({
          command: "library_move_directory",
          args: {
            old_path: scanDir.path,
            new_path: path.value,
            domain: "video",
            dry_run: true,
          },
        }),
      );
      button(modal, "confirm move").click();
      await settle();
      expect(directories[0]).toMatchObject({ path: "/library/new-video", domain: "video" });
      expect(host.querySelector(".modal")).toBeNull();
    });

    it("does not claim the media type was saved by an older server that ignores it", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      mount(remote, [scanDir]);
      confirmDomain = false;
      const modal = await edit();
      choose(modal, "video");
      button(modal, "save changes").click();
      await settle();
      expect(host.querySelector(".modal")).toBe(modal);
      expect(modal.textContent).toContain("the server did not save the media type");
      expect(modal.textContent).toContain("update the server");
    });
  });

  it("shows scan activity immediately, follows real jobs, and preserves the row on completion", async () => {
    vi.useFakeTimers();
    mount(remote, [scanDir]);
    let resolve!: (reply: unknown) => void;
    scanReply = new Promise((done) => {
      resolve = done;
    });
    const row = await scan();
    expect(row.querySelector('[role="status"]')?.textContent).toBe("scanning for media files...");
    expect(row.querySelector("button")?.disabled).toBe(true);
    resolve({
      success: true,
      session_id: "scan-session",
      files_discovered: 1,
      jobs_created: 1,
      message: "created 1 import job(s)",
    });
    await settle();
    expect(row.querySelector('[role="status"]')?.textContent).toContain("1 running");
    scanStatus = Promise.resolve({ pending: 0, running: 0, completed: 1, failed: 0, total: 1 });
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(row.querySelector('[role="status"]')?.textContent).toContain("scan complete");
    expect(host.querySelector(".directory-item")).toBe(row);
    expect(row.querySelector("button")?.disabled).toBe(false);
  });

  it("shows and logs scan dispatch failures beside the selected directory", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mount(remote, [scanDir]);
    const failure = new Error("remote disconnected");
    scanReply = Promise.reject(failure);
    const row = await scan();
    expect(row.querySelector('[role="alert"]')?.textContent).toContain("remote disconnected");
    expect(log).toHaveBeenCalledWith("scan failed:", scanDir.path, failure);
    expect(row.querySelector("button")?.disabled).toBe(false);
  });
});
