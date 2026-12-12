// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueueSidebar } from "./QueueSidebar";

let enabled: () => boolean;
let paused: () => boolean;
let setPaused: (value: boolean) => void;
let active: () => number;

vi.mock("@tanstack/solid-virtual", () => ({
  createVirtualizer: () => ({
    getVirtualItems: () => [],
    getTotalSize: () => 0,
    scrollToIndex: vi.fn(),
  }),
}));
vi.mock("../../app/services/storage/db", () => ({
  getAutoDownloadEnabled: () => enabled(),
  getSyncQueueToLocal: () => true,
  setAutoDownloadEnabled: vi.fn(),
}));
vi.mock("../../music/services/autoDownload", () => ({
  onAutoDownloadEnabled: vi.fn(),
  pauseAutoDownload: () => setPaused(true),
}));
vi.mock("../../music/services/download", () => ({
  isDownloadsPaused: () => paused(),
  getActiveDownloadCount: () => active(),
}));
vi.mock("../../app/services/players/activeTarget", () => ({
  isRemoteTargetActive: () => false,
}));
vi.mock("../../app/services/players/remoteQueueMirror", () => ({
  optimisticRemoteQueue: () => [],
  cancelPendingRemoteQueueItem: vi.fn(),
}));
vi.mock("../../app/services/players/remotePlaybackControl", () => ({
  remoteAutoDownloadEnabled: () => false,
  remoteSetAutoDownloadEnabled: vi.fn(),
  remoteQueue: () => [],
  remotePositionMs: () => 0,
  remoteOptimisticCurrentIndex: () => -1,
  remoteReorderQueue: vi.fn(),
  remoteRemoveFromQueue: vi.fn(),
  remoteStatusKnown: () => false,
}));
vi.mock("../../app/services/transfers/blobTransferRegistry", () => ({
  startUploadTransferPolling: () => () => {},
}));
vi.mock("../../app/services/backgroundImage", () => ({ getBackgroundConfig: () => null }));
vi.mock("../../app/services/charnel", () => ({ isCharnelMode: () => false }));
vi.mock("../../utils/isMobile", () => ({ isMobile: () => false }));
vi.mock("../icons/registry", () => ({ Icon: () => null }));
vi.mock("./QueueSongRow", () => ({ QueueSongRow: () => null }));
vi.mock("./VideoQueueRow", () => ({ VideoQueueRow: () => null }));
vi.mock("./RemoteQueueRow", () => ({ RemoteQueueRow: () => null }));
vi.mock("./RadioRequestQueueRow", () => ({ RadioRequestQueueRow: () => null }));
vi.mock("./QueuePlayerTargetRow", () => ({ QueuePlayerTargetRow: () => null }));
vi.mock("../media/MediaThumbnail", () => ({ MediaThumbnail: () => null }));
vi.mock("../overlays/ContextMenu", () => ({ ContextMenu: () => null }));
vi.mock("../text/MarqueeText", () => ({ MarqueeText: () => null }));

let host: HTMLDivElement;
let dispose: (() => void) | undefined;
beforeEach(() => {
  [enabled] = createSignal(true);
  [paused, setPaused] = createSignal(false);
  [active] = createSignal(0);
  host = document.createElement("div");
  document.body.appendChild(host);
});
afterEach(() => {
  dispose?.();
  host.remove();
});

function mount(pendingCount: number, resume = () => setPaused(false)) {
  dispose = render(() => (
    <QueueSidebar
      isOpen
      variant="inline"
      items={[]}
      currentIndex={-1}
      historyEntries={[]}
      pendingDownloadCount={pendingCount}
      onResumeDownloads={resume}
      onClose={vi.fn()}
      onItemClick={vi.fn()}
      onRemoveItem={vi.fn()}
      onClearAll={vi.fn()}
    />
  ), host);
}

describe("queue download control", () => {
  it("pauses running auto downloads and resumes paused downloads", () => {
    const resume = vi.fn(() => setPaused(false));
    mount(4, resume);
    const button = [...host.querySelectorAll("button")].find((item) =>
      item.textContent?.includes("pause downloads")
    )!;
    expect(button.textContent).toContain("(4 pending)");
    button.click();
    expect(paused()).toBe(true);
    expect(button.textContent).toContain("resume downloads");
    button.click();
    expect(resume).toHaveBeenCalledOnce();
    expect(button.textContent).toContain("pause downloads");
  });

  it("keeps pause available for the final active batch without printing zero pending", () => {
    [active] = createSignal(2);
    mount(0);
    expect(host.textContent).toContain("pause downloads");
    expect(host.textContent).not.toContain("pending");
  });

  it("does not offer an ineffective resume action when auto download is off", () => {
    [enabled] = createSignal(false);
    mount(4);
    expect(host.textContent).not.toContain("downloads");
  });
});
