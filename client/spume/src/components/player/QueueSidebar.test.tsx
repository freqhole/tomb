// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueueSidebar } from "./QueueSidebar";
import type { MediaItem } from "../../app/services/storage/mediaItem";

let enabled: () => boolean;
let paused: () => boolean;
let setPaused: (value: boolean) => void;
let active: () => number;
let charnel = false;

function MockQueueRow(props: {
  index: number;
  isDragging: boolean;
  onPointerDown: (e: PointerEvent) => void;
  onTouchStart?: (e: TouchEvent) => void;
}) {
  return (
    <div
      data-queue-row
      data-dragging={String(props.isDragging)}
      onPointerDown={props.onPointerDown}
      onTouchStart={props.onTouchStart}
    />
  );
}

vi.mock("@tanstack/solid-virtual", () => ({
  createVirtualizer: (options: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: options.count }, (_, index) => ({ index, start: index * 68 })),
    getTotalSize: () => options.count * 68,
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
vi.mock("../../app/services/charnel", () => ({ isCharnelMode: () => charnel }));
vi.mock("../../utils/isMobile", () => ({ isMobile: () => false }));
vi.mock("../icons/registry", () => ({ Icon: () => null }));
vi.mock("./QueueSongRow", () => ({ QueueSongRow: MockQueueRow }));
vi.mock("./VideoQueueRow", () => ({ VideoQueueRow: MockQueueRow }));
vi.mock("./RemoteQueueRow", () => ({ RemoteQueueRow: () => null }));
vi.mock("./RadioRequestQueueRow", () => ({ RadioRequestQueueRow: () => null }));
vi.mock("./QueuePlayerTargetRow", () => ({ QueuePlayerTargetRow: () => null }));
vi.mock("../media/MediaThumbnail", () => ({ MediaThumbnail: () => null }));
vi.mock("../overlays/ContextMenu", () => ({ ContextMenu: () => null }));
vi.mock("../text/MarqueeText", () => ({ MarqueeText: () => null }));

let host: HTMLDivElement;
let dispose: (() => void) | undefined;
beforeEach(() => {
  charnel = false;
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

function mount(
  pendingCount: number,
  resume = () => setPaused(false),
  items: MediaItem[] = [],
  onReorder?: (from: number, to: number) => void
) {
  dispose = render(
    () => (
      <QueueSidebar
        isOpen
        variant="inline"
        items={items}
        onReorder={onReorder}
        currentIndex={-1}
        historyEntries={[]}
        pendingDownloadCount={pendingCount}
        onResumeDownloads={resume}
        onClose={vi.fn()}
        onItemClick={vi.fn()}
        onRemoveItem={vi.fn()}
        onClearAll={vi.fn()}
      />
    ),
    host
  );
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

  describe("queue touch sorting", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    function mountRows(onReorder: (from: number, to: number) => void) {
      const items = ["first", "second"].map<MediaItem>((id) => ({
        kind: "video",
        video: {
          id,
          title: id,
          media_blob_id: id,
          content_type: "movie",
          created_at: 0,
          updated_at: 0,
          source_type: "remote",
          is_offline: false,
        },
      }));
      mount(0, () => {}, items, onReorder);
      return host.querySelector<HTMLElement>("[data-queue-row]")!;
    }

    function send(row: HTMLElement, type: string, y: number) {
      const contact: Touch = {
        identifier: 1,
        target: row,
        clientX: 20,
        clientY: y,
        pageX: 20,
        pageY: y,
        screenX: 20,
        screenY: y,
        radiusX: 1,
        radiusY: 1,
        rotationAngle: 0,
        force: 1,
      };
      const event = new TouchEvent(type, {
        bubbles: true,
        cancelable: true,
        touches: type === "touchend" || type === "touchcancel" ? [] : [contact],
        changedTouches: [contact],
      });
      row.dispatchEvent(event);
      return event;
    }

    it.each([false, true])("only sorts after a stationary hold (Charnel: %s)", (mode) => {
      charnel = mode;
      const reorder = vi.fn();
      const row = mountRows(reorder);
      send(row, "touchstart", 20);
      expect(send(row, "touchmove", 100).defaultPrevented).toBe(false);
      vi.advanceTimersByTime(1000);
      send(row, "touchend", 100);
      expect(row.dataset.dragging).toBe("false");
      expect(reorder).not.toHaveBeenCalled();
      send(row, "touchstart", 20);
      vi.advanceTimersByTime(500);
      expect(row.dataset.dragging).toBe("true");
      expect(send(row, "touchmove", 100).defaultPrevented).toBe(true);
      expect(send(row, "touchend", 100).defaultPrevented).toBe(true);
      expect(reorder).toHaveBeenCalledWith(0, 1);
      expect(row.dataset.dragging).toBe("false");
    });

    it("clears an activated touch drag on cancellation without reordering", () => {
      const reorder = vi.fn();
      const row = mountRows(reorder);
      send(row, "touchstart", 20);
      vi.advanceTimersByTime(500);
      send(row, "touchmove", 100);
      send(row, "touchcancel", 100);
      expect(row.dataset.dragging).toBe("false");
      send(row, "touchend", 100);
      expect(reorder).not.toHaveBeenCalled();
    });

    it("keeps mouse dragging working and cancels only the captured pointer", () => {
      charnel = true;
      const reorder = vi.fn();
      const row = mountRows(reorder);
      const release = vi.fn();
      Object.defineProperties(row, {
        setPointerCapture: { value: vi.fn() },
        hasPointerCapture: { value: () => true },
        releasePointerCapture: { value: release },
      });
      const pointer = (type: string, id: number, y: number) => {
        const event = new MouseEvent(type, { bubbles: true, clientY: y, button: 0 });
        Object.defineProperties(event, {
          pointerType: { value: "mouse" },
          pointerId: { value: id },
          isPrimary: { value: true },
        });
        row.dispatchEvent(event);
      };
      pointer("pointerdown", 1, 20);
      pointer("pointermove", 1, 40);
      pointer("pointermove", 1, 100);
      expect(row.dataset.dragging).toBe("true");
      pointer("pointercancel", 2, 100);
      expect(row.dataset.dragging).toBe("true");
      pointer("pointercancel", 1, 100);
      expect(row.dataset.dragging).toBe("false");
      expect(release).toHaveBeenCalledWith(1);
      pointer("pointerup", 1, 100);
      expect(reorder).not.toHaveBeenCalled();
    });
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
