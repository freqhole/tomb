// @vitest-environment jsdom

import { render } from "solid-js/web";
import type { JSX } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DiscoveredStation } from "../../app/services/radio/radioDiscovery";
import { RadioView } from "./RadioView";
import { showShareModal } from "../hooks/modals";
import { buildSharePayload } from "../../components/share/buildSharePayload";
import { buildShareUrls, decodeShareToken } from "../../utils/permalink";
import { createRemote } from "../../app/services/remotes/remoteManager";
import { createPendingRemote } from "../../app/services/storage/db";

const mocks = vi.hoisted(() => ({
  discover: vi.fn(),
  tune: vi.fn(async () => {}),
  status: vi.fn<() => "idle" | "playing">(() => "idle"),
  peer: vi.fn<() => string | null>(() => null),
  stationId: vi.fn<() => string | null>(() => null),
}));

vi.mock("@solidjs/router", () => ({
  useNavigate: () => vi.fn(),
  useSearchParams: () => [{}, vi.fn()],
}));
vi.mock("../../app/shell/topNavSlots", () => ({
  useTopNavSlots: () => ({
    setHideSearch: vi.fn(),
    setSearchContent: vi.fn(),
    setSearchExpanded: vi.fn(),
  }),
}));
vi.mock("../../library/views/graph/CrossRemoteTopNavSearch", () => ({
  CrossRemoteTopNavSearch: () => null,
}));
vi.mock("../../components/layout/TwoColumnLayout", () => ({
  TwoColumnLayout: (props: { leftColumn: JSX.Element; rightColumn: JSX.Element }) => (
    <>
      {props.leftColumn}
      {props.rightColumn}
    </>
  ),
}));
vi.mock("../../components/overlays/ContextMenu", () => ({
  ContextMenu: (props: { children: JSX.Element }) => <>{props.children}</>,
}));
vi.mock("../../components/media/MediaThumbnail", () => ({ MediaThumbnail: () => null }));
vi.mock("../../components/icons/registry", () => ({ Icon: () => null }));
vi.mock("../../config/breakpoints", () => ({ isNarrowViewport: () => false }));
vi.mock("../../app/services/radio/radioDiscovery", () => ({
  discoverStations: mocks.discover,
  sourceToRemoteRef: () => ({ transport: "http", is_charnel_managed: true }),
}));
vi.mock("../../app/services/radio/radioService", () => ({
  radioArtUrl: () => null,
  radioCurrentPeerAddr: mocks.peer,
  radioCurrentStationId: mocks.stationId,
  radioError: () => null,
  radioListenerCount: () => 0,
  radioNowPlaying: () => null,
  radioStatus: mocks.status,
}));
vi.mock("../../app/services/players/playerRadio", () => ({ tuneRadio: mocks.tune }));
vi.mock("../../app/services/remotes/remoteManager", () => ({
  createRemote: vi.fn(),
  getAllRemotes: async () => [],
  getRemoteByPeerAddr: async () => null,
  getTauriManagedRemote: async () => null,
  onRemoteStatusChange: vi.fn(),
}));
vi.mock("../../app/services/storage/db", () => ({
  createPendingRemote: vi.fn(),
  deletePendingRemoteByPeerAddr: vi.fn(),
  getPendingRemoteByPeerAddr: async () => null,
}));
vi.mock("../../app/services/charnel", () => ({
  isCharnelMode: () => false,
  getLocalNodeId: () => null,
}));
vi.mock("../../app/services/radio/radioHistory", () => ({
  getHistoryPage: async () => [],
  countHistory: async () => 0,
  clearHistory: vi.fn(),
  radioHistoryVersion: () => 0,
}));
vi.mock("../../app/api/client", () => ({ getClientForRemote: vi.fn() }));
vi.mock("../../app/services/radio/radioImageCarousel", () => ({ openRadioImageCarousel: vi.fn() }));
vi.mock("../services/queue/queueHistory", () => ({ addRadioStationHistoryEntry: vi.fn() }));
vi.mock("../services/storage/blobResolver", () => ({ resolveBlobUrl: vi.fn() }));
vi.mock("../hooks/modals", () => ({ showShareModal: vi.fn() }));
vi.mock("./RadioQueueList", () => ({ RadioQueueList: () => null }));

function station(
  name: string,
  options: {
    request?: boolean;
    running?: boolean;
    songId?: string;
    title?: string;
    listeners?: number;
    public?: boolean;
  } = {}
): DiscoveredStation {
  return {
    station_id: name,
    name,
    description: null,
    listener_count: options.listeners ?? 0,
    is_default: false,
    is_public: options.public ?? true,
    is_running: options.running ?? true,
    accepts_requests: options.request ?? false,
    content_mode: "audio_or_video",
    now_playing: {
      kind: "song",
      song_id: options.songId ?? "",
      title: options.title ?? "",
      artist: null,
      album: null,
    },
    source: { kind: "self", id: "self", label: "library" },
  };
}

let host: HTMLDivElement;
let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  host?.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  mocks.status.mockReturnValue("idle");
  mocks.peer.mockReturnValue(null);
  mocks.stationId.mockReturnValue(null);
});

async function mount(stations: DiscoveredStation[]) {
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    }
  );
  mocks.discover.mockResolvedValue(stations);
  host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <RadioView />, host);
  await vi.waitFor(() => expect(host.querySelectorAll("li")).toHaveLength(stations.length));
}

function button(text: string): HTMLButtonElement {
  const found = [...host.querySelectorAll("button")].find((item) =>
    item.textContent?.trim() === text
  );
  expect(found).toBeDefined();
  return found!;
}

describe("radio stations", () => {
  it.each([
    ["query_param", "wasm"],
    ["pending", "wasm"],
    ["query_param", "http"],
    ["pending", "http"],
  ] as const)(
    "shares a %s %s station without adding its remote",
    async (kind, transport) => {
      const shared = station("guest station");
      shared.description = "guest-accessible radio";
      const identity = { kind, id: "guest source", label: "radio host" };
      shared.source =
        transport === "wasm"
          ? { ...identity, peer_addr: "a".repeat(64) }
          : { ...identity, base_url: "https://radio.example.com" };
      await mount([shared]);
      host.querySelector<HTMLLIElement>("li")!.querySelector("button")!.click();
      host.querySelector<HTMLButtonElement>('button[title="share station"]')!.click();

      expect(showShareModal).toHaveBeenCalledOnce();
      const options = vi.mocked(showShareModal).mock.calls[0][0];
      const source = options.source();
      expect(source).toBeTruthy();
      const payload = buildSharePayload(options.target, source!);
      const urls = buildShareUrls(payload, "https://spume.freqhole.net");
      expect(decodeShareToken(new URL(urls.webUrl).searchParams.get("share")!)).toMatchObject({
        s:
          transport === "wasm"
            ? { n: `ed25519-v1:${shared.source.peer_addr}` }
            : { h: shared.source.base_url },
        k: "radio_station",
        i: shared.station_id,
        t: shared.name,
        a: shared.description,
      });
      expect(createRemote).not.toHaveBeenCalled();
      expect(createPendingRemote).not.toHaveBeenCalled();
    }
  );

  it("groups and labels request stations without showing zero listeners", async () => {
    await mount([
      station("ordinary", { title: "rotation", songId: "song" }),
      station("idle request", { request: true, running: false }),
      station("other", { title: "playing", songId: "song", listeners: 2 }),
      station("active request", { request: true, title: "requested song", songId: "song" }),
    ]);

    const rows = [...host.querySelectorAll("li")];
    expect(rows.map((row) => row.querySelector("button")?.textContent?.trim())).toEqual([
      expect.stringContaining("idle request"),
      expect.stringContaining("active request"),
      expect.stringContaining("ordinary"),
      expect.stringContaining("other"),
    ]);
    expect(rows[0].textContent).toContain("request stations");
    expect(rows[0].querySelector("button")?.textContent).toContain("request");
    expect(rows[2].textContent).toContain("stations");
    expect(rows[2].textContent).toContain("rotation");
    expect(rows[2].textContent).not.toContain(" · rotation");
    expect(rows[3].textContent).toContain("2 listening · playing");
    expect(host.textContent).not.toMatch(/0 (listening|listeners?)/);
    expect(host.textContent).not.toMatch(/not started yet|tap (play to )?tune in/);
  });

  it("explains an idle request station while keeping listen clickable", async () => {
    await mount([station("idle request", { request: true, running: false })]);
    host.querySelector<HTMLLIElement>("li")!.querySelector("button")!.click();
    await vi.waitFor(() => expect(host.textContent).toContain("find a song or video"));
    expect(host.textContent).toContain("nothing playing right now");
    expect(host.textContent).toContain("request station");
    const listen = button("listen");
    expect(listen.disabled).toBe(false);
    expect(listen.className).toContain("bg-neutral-800");
    listen.click();
    await vi.waitFor(() =>
      expect(mocks.tune).toHaveBeenCalledWith(
        "self",
        expect.objectContaining({ stationId: "idle request", acceptsRequests: true })
      )
    );
  });

  it("updates the selected preview when a request station starts playing", async () => {
    await mount([station("requests", { request: true, title: "waiting for requests…" })]);
    host.querySelector<HTMLLIElement>("li")!.querySelector("button")!.click();
    expect(button("listen").className).toContain("bg-neutral-800");
    mocks.discover.mockResolvedValue([
      station("requests", { request: true, songId: "song", title: "new song" }),
    ]);
    button("refresh").click();
    await vi.waitFor(() => expect(host.textContent).toContain("now playing: new song"));
    expect(button("listen").className).toContain("bg-fuchsia-700");
    expect(host.textContent).not.toContain("nothing playing right now");
  });

  it("regroups a station when its request setting changes on refresh", async () => {
    await mount([station("ordinary"), station("other", { request: true })]);
    mocks.discover.mockResolvedValue([
      station("ordinary", { request: true }),
      station("other"),
    ]);
    button("refresh").click();
    await vi.waitFor(() => {
      const rows = [...host.querySelectorAll("li")];
      expect(rows[0].textContent).toContain("ordinary");
      expect(rows[0].querySelector("button")?.textContent).toContain("request");
      expect(rows[1].querySelector("button")?.textContent).not.toContain("request");
    });
  });

  it("keeps the normal listen style and history guidance for other stations", async () => {
    await mount([station("ordinary", { running: false })]);
    host.querySelector<HTMLLIElement>("li")!.querySelector("button")!.click();
    await vi.waitFor(() => expect(host.textContent).toContain("tune into a station"));
    expect(button("listen").className).toContain("bg-fuchsia-700");
    expect(host.textContent).not.toContain("nothing playing right now");
    expect(host.textContent).not.toContain("not started yet");
  });

  it("omits a zero listener count in the tuned station details", async () => {
    mocks.status.mockReturnValue("playing");
    mocks.peer.mockReturnValue("self");
    mocks.stationId.mockReturnValue("ordinary");
    await mount([station("ordinary", { title: "rotation", songId: "song" })]);
    expect(host.textContent).toContain("ordinary");
    expect(host.textContent).not.toMatch(/0 (listening|listeners?)/);
  });

  it.each([true, false])("labels public status in a station preview (public: %s)", async (isPublic) => {
    await mount([station("ordinary", { public: isPublic })]);
    host.querySelector<HTMLLIElement>("li")!.querySelector("button")!.click();
    expect([...host.querySelectorAll("span")].some((span) => span.textContent === "public")).toBe(
      isPublic
    );
  });

  it.each([true, false])("labels public status in tuned station details (public: %s)", async (isPublic) => {
    mocks.status.mockReturnValue("playing");
    mocks.peer.mockReturnValue("self");
    mocks.stationId.mockReturnValue("ordinary");
    await mount([station("ordinary", { public: isPublic })]);
    expect([...host.querySelectorAll("span")].some((span) => span.textContent === "public")).toBe(
      isPublic
    );
  });
});
