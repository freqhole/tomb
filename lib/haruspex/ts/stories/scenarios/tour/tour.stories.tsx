import { SocialPanel } from "@freqhole/haruspex/solid/ui";
import { cast } from "@freqhole/haruspex/testing";
import QrScanner from "qr-scanner";
import { batch, createSignal, onCleanup, onMount, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, waitFor, within } from "storybook/test";
import { Flyout, Pane } from "../../_stage/stage";
import { withPreviewWidth } from "../../_support/preview-width";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";
import { linkCode } from "../../components/devices/fixtures";
import { GroupScenario } from "../groups/group-scenario";
import { PanelSetup } from "../first-run/panel-setup";
import { LinkTourScenario } from "../first-run/link-scenario";
import { AppConnectionsScenario } from "../apps/app-connections-scenario";
import { SecurityDevicesScenario } from "../devices/security-devices-scenario";
import {
  closeSocialScenarioWorld,
  createSocialScenarioWorld,
  type SocialScenarioSeed,
  type SocialScenarioWorld,
} from "../friends/scenario-world";
import { FriendRequestCast } from "../friends/friend-request-cast";
import { createPanelScenarioControls, type Tab } from "../panel/scenario-controls";
import { ConversationScenario } from "../chat/conversation-scenario";
import { GroupConversationScenario } from "../chat/group-conversation-scenario";
import { CrossAppInboxScenario } from "../inbox/cross-app-scenario";
import "./tour.css";

type TourWorld = SocialScenarioWorld;
type TourSnapshot = Awaited<ReturnType<TourWorld["peers"]["nancy"]["snapshot"]>>;

const slides: readonly {
  id: string;
  title: string;
  detail: string;
  seed: SocialScenarioSeed;
  tab?: Tab;
  adding?: boolean;
}[] = [
  {
    id: "setup",
    title: "set up an identity",
    detail:
      "you can start a new identity, or alternatively link an existing identity from another device.",
    seed: "empty",
  },
  {
    id: "link",
    title: "optionally link an existing identity",
    detail:
      "instead of starting a new identity, you can link an existing identity you already setup somewhere else. this guide simulates the existing device; compare the words before confirming on both devices.",
    seed: "empty",
  },
  {
    id: "add",
    title: "add a friend",
    detail:
      "a request uses the other person's peer ID and an optional introduction. the sample cast supplies both fields and can respond to the request.",
    seed: "empty",
    tab: "friends",
    adding: true,
  },
  {
    id: "groups",
    title: "groups",
    detail:
      "groups bring people together around a shared activity. a group can be created and friends can be invited.",
    seed: "friends",
  },
  {
    id: "chat",
    title: "conversation",
    detail:
      "messages and reactions appear in a conversation. the guide can simulate a message from sluggo; delivery and read receipts are simulated.",
    seed: "friends",
  },
  {
    id: "group-chat",
    title: "group conversation",
    detail:
      "a group has a shared conversation. after a message is sent, someone in the sample record club may reply, react, or stay quiet; the replies are simulated.",
    seed: "friends",
  },
  {
    id: "devices",
    title: "linked devices",
    detail:
      "devices can share an identity. this preview shows device management and the matching-words step used when linking.",
    seed: "friends",
  },
  {
    id: "apps",
    title: "app connections",
    detail:
      "apps can request specific access. this preview shows a sample consent request and connected apps.",
    seed: "friends",
  },
  {
    id: "inbox",
    title: "cross-app inbox",
    detail:
      "an inbox can show items from different apps. these sample cards only report selected actions; they do not open or deliver content.",
    seed: "friends",
  },
  {
    id: "profile",
    title: "your profile",
    detail:
      "your profile contains your display name, bio, avatar, and accent color. your peer ID identifies your identity across linked devices. copy and share it, or show its QR code, so someone can send you a friend request. groups can also bring people together without automatically adding them as friends.",
    seed: "friends",
    tab: "settings",
  },
  {
    id: "settings",
    title: "online visibility",
    detail: "online visibility controls who can see the identity's presence.",
    seed: "friends",
    tab: "settings",
  },
  {
    id: "reachability",
    title: "who can reach this identity",
    detail:
      "friends limits ordinary connections to friends, but friend requests can still arrive. nobody prevents these direct sample requests. future hub, lychgate, and app policies may include people beyond the friends list; those policies are still evolving.",
    seed: "reachability",
    tab: "settings",
  },
];

function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("tour action cancelled", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, milliseconds);
    const abort = () => {
      clearTimeout(timer);
      reject(new DOMException("tour action cancelled", "AbortError"));
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

function GuidedTour() {
  const [world, setWorld] = createSignal<TourWorld>();
  const [index, setIndex] = createSignal(0);
  const [busy, setBusy] = createSignal(false);
  const [panelOpen, setPanelOpen] = createSignal(false);
  const [status, setStatus] = createSignal("preparing the sample world");
  const [error, setError] = createSignal<string>();
  const [actionsMount, setActionsMount] = createSignal<HTMLElement>();
  let panel: HTMLElement | undefined;
  let operation: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let driving = false;
  let unwatch = () => {};
  let pending: Promise<void> | undefined;

  const cancel = () => {
    operation?.abort();
    operation = undefined;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const pause = () => {
    if (["link", "chat", "group-chat", "inbox"].includes(slides[index()].id)) return;
    if (driving || (busy() && !operation)) return;
    cancel();
    setStatus("automatic navigation paused.");
  };
  const click = (element: HTMLElement) => {
    driving = true;
    try {
      element.click();
    } finally {
      driving = false;
    }
  };
  const { control, openAddFriend, openTab } = createPanelScenarioControls(() => panel, click);
  const report = (cause: unknown) => {
    if (disposed || (cause instanceof DOMException && cause.name === "AbortError")) return;
    console.error("tour action failed", cause);
    setError(cause instanceof Error ? cause.message : String(cause));
    setStatus("the demonstration could not continue.");
  };
  const changePanelOpen = (open: boolean) => {
    setPanelOpen(open);
  };
  const demonstrate = () => {
    cancel();
    setError(undefined);
    const slide = slides[index()];
    if (
      ["setup", "link", "chat", "group-chat", "groups", "apps", "inbox", "devices"].includes(
        slide.id,
      )
    ) {
      setStatus(
        slide.id === "setup"
          ? "identity setup can create or link a profile."
          : "ready for next slide!",
      );
      return;
    }
    const controller = (operation = new AbortController());
    setStatus("showing this step in the sample panel");
    timer = setTimeout(() => {
      timer = undefined;
      void (async () => {
        await openTab(slide.tab, controller.signal);
        if (slide.id === "profile" && !panel?.querySelector(".hx-profile-tab"))
          click(await control("settings-profile", controller.signal));
        if (slide.adding) {
          await delay(500, controller.signal);
          if (!panel?.querySelector('[data-tour="friend-id"]'))
            await openAddFriend(controller.signal);
        }
        if (!controller.signal.aborted) setStatus("the sample panel is ready.");
      })().catch(report);
    }, 650);
  };
  const watchWorld = (current: TourWorld, initial: TourSnapshot) => {
    const previous = new Map(
      initial.requests.incoming.map((request) => [request.id, request.status]),
    );
    const outgoing = new Set(initial.requests.outgoing.map((request) => request.id));
    let last = initial;
    let revision = 0;
    return current.peers.nancy.subscribe(() => {
      const currentRevision = ++revision;
      void current.peers.nancy.snapshot().then((snapshot) => {
        if (disposed || world() !== current || currentRevision !== revision) return;
        for (const request of snapshot.requests.incoming) {
          if (
            slides[index()].id === "reachability" &&
            previous.get(request.id) === "pending" &&
            request.status !== "pending"
          ) {
            setStatus(`${request.person.name}'s request was ${request.status}.`);
          }
          previous.set(request.id, request.status);
        }
        for (const request of snapshot.requests.outgoing) {
          if (slides[index()].id === "add" && !outgoing.has(request.id)) {
            setStatus(`request sent to ${request.person.name}.`);
          }
          outgoing.add(request.id);
        }
        if (
          slides[index()].id === "profile" &&
          (snapshot.self.name !== last.self.name ||
            snapshot.self.bio !== last.self.bio ||
            snapshot.self.accent !== last.self.accent ||
            snapshot.self.avatar !== last.self.avatar ||
            snapshot.self.picture !== last.self.picture)
        ) {
          setStatus("the sample profile was updated.");
        }
        if (
          ["settings", "reachability"].includes(slides[index()].id) &&
          snapshot.presence.audience !== last.presence.audience
        ) {
          setStatus(`online visibility changed to ${snapshot.presence.audience}.`);
        } else if (
          ["settings", "reachability"].includes(slides[index()].id) &&
          snapshot.reachability !== last.reachability
        ) {
          setStatus(`reachability changed to ${snapshot.reachability}.`);
        }
        last = snapshot;
      }, report);
    });
  };
  const enter = async (next: number) => {
    if (busy() || next < 0 || next >= slides.length) return;
    cancel();
    setBusy(true);
    setError(undefined);
    setStatus("preparing the sample world");
    let prepared: TourWorld | undefined;
    try {
      prepared = await createSocialScenarioWorld(slides[next].seed);
      const initial = await prepared.peers.nancy.snapshot();
      if (disposed) {
        const unused = prepared;
        prepared = undefined;
        await closeSocialScenarioWorld(unused);
        return;
      }
      const previous = world();
      const nextOpen = slides[next].id === "setup";
      unwatch();
      batch(() => {
        setWorld(prepared);
        setIndex(next);
        setPanelOpen(nextOpen);
      });
      unwatch = watchWorld(prepared, initial);
      prepared = undefined;
      if (previous) await closeSocialScenarioWorld(previous);
      if (!disposed) demonstrate();
    } catch (cause) {
      if (prepared) {
        try {
          await closeSocialScenarioWorld(prepared);
        } catch (cleanupError) {
          console.error("could not close tour world peers", cleanupError);
        }
      }
      report(cause);
    } finally {
      if (!disposed) setBusy(false);
    }
  };
  const track = (task: Promise<void>) => {
    pending = task;
    void task.then(
      () => {
        if (pending === task) pending = undefined;
      },
      (cause) => {
        if (pending === task) pending = undefined;
        report(cause);
      },
    );
  };
  const run = (action: () => Promise<void>) => track(action());
  onMount(() => {
    run(() => enter(0));
  });
  onCleanup(() => {
    disposed = true;
    cancel();
    unwatch();
    const current = world();
    if (current) {
      void (pending ?? Promise.resolve())
        .then(() => closeSocialScenarioWorld(current))
        .catch((cause) => console.error("could not close tour world peers", cause));
    }
  });
  return (
    <main class="sb-tour">
      <section
        ref={(element) => {
          panel = element;
        }}
        class="sb-tour__panel"
        aria-label={
          ["chat", "group-chat", "inbox"].includes(slides[index()].id)
            ? "sample scenario"
            : "sample social panel"
        }
        onPointerDown={pause}
        onKeyDown={pause}
        onClick={(event) => {
          if (driving) return;
          const target =
            event.target instanceof Element
              ? event.target.closest<HTMLElement>("[data-tour]")
              : null;
          if (target?.dataset.tour === "panel-trigger" && slides[index()].id !== "setup")
            setStatus("the avatar controls the social panel.");
          else if (target?.dataset.tour?.startsWith("tab-"))
            setStatus(`the ${target.dataset.tour.slice(4)} tab is open.`);
        }}
      >
        <Show
          when={["chat", "group-chat", "inbox"].includes(slides[index()].id)}
          fallback={
            <Pane cast="nancy">
              <Show
                when={slides[index()].id === "setup"}
                fallback={
                  <Show
                    keyed
                    when={world()}
                    fallback={<p role="status">preparing the sample world</p>}
                  >
                    {(current) =>
                      slides[index()].id === "link" ? (
                        <Show when={actionsMount()}>
                          {(mount) => (
                            <LinkTourScenario actionsMount={mount()} onStatus={setStatus} />
                          )}
                        </Show>
                      ) : slides[index()].id === "groups" ? (
                        <GroupScenario
                          peer={current.peers.nancy}
                          onStatus={setStatus}
                          onBusy={setBusy}
                          onTask={track}
                        />
                      ) : slides[index()].id === "apps" ? (
                        <AppConnectionsScenario onStatus={setStatus} />
                      ) : slides[index()].id === "devices" ? (
                        <SecurityDevicesScenario onStatus={setStatus} />
                      ) : (
                        <SocialPanel
                          peer={current.peers.nancy}
                          open={panelOpen()}
                          onOpenChange={changePanelOpen}
                          Flyout={Flyout}
                        />
                      )
                    }
                  </Show>
                }
              >
                <Show when={world()} fallback={<p role="status">preparing the sample world</p>}>
                  <PanelSetup
                    open={panelOpen()}
                    onOpenChange={changePanelOpen}
                    onReady={() => setStatus("identity setup!")}
                  />
                </Show>
              </Show>
            </Pane>
          }
        >
          <Show when={actionsMount()}>
            {(mount) => (
              <Show
                when={slides[index()].id === "chat"}
                fallback={
                  <Show
                    when={slides[index()].id === "group-chat"}
                    fallback={<CrossAppInboxScenario actionsMount={mount()} onStatus={setStatus} />}
                  >
                    <GroupConversationScenario onStatus={setStatus} />
                  </Show>
                }
              >
                <ConversationScenario actionsMount={mount()} onStatus={setStatus} />
              </Show>
            )}
          </Show>
        </Show>
      </section>
      <aside class="sb-tour__guide" aria-label="tour guidance">
        <p class="sb-tour__eyebrow">
          guided demo · {index() + 1} of {slides.length}
        </p>
        <h2>{slides[index()].title}</h2>
        <p>{slides[index()].detail}</p>
        <p class="sb-tour__status" role="status">
          {status()}
        </p>
        <Show when={error()}>{(message) => <p role="alert">{message()}</p>}</Show>
        <div ref={setActionsMount} />
        <Show when={slides[index()].id === "add" || slides[index()].id === "reachability"}>
          <Show keyed when={world()}>
            {(current) => (
              <FriendRequestCast
                world={current}
                panel={() => panel}
                mode={slides[index()].id === "add" ? "outgoing" : "incoming"}
                onStart={cancel}
                onStatus={setStatus}
                onBusy={setBusy}
                onTask={track}
              />
            )}
          </Show>
        </Show>
        <div class="sb-tour__actions sb-tour__navigation">
          <button
            type="button"
            class="hx-button hx-button--secondary"
            disabled={busy() || index() === 0}
            onClick={() => {
              run(() => enter(index() - 1));
            }}
          >
            previous
          </button>
          <button
            type="button"
            class="hx-button hx-button--primary"
            disabled={busy() || index() === slides.length - 1}
            onClick={() => {
              run(() => enter(index() + 1));
            }}
          >
            next
          </button>
        </div>
      </aside>
    </main>
  );
}

const meta = {
  title: "Tour",
  parameters: { haruspex: { flow: "tour", compactDocs: true } },
  render: () => <GuidedTour />,
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const Guided: Story = {
  tags: ["!dev", "long-play"],
  play: autoplay(async (context) => {
    const canvas = within(context.canvasElement);
    const t = storyTranslator(context.globals.locale);
    const guide = within(canvas.getByRole("complementary", { name: "tour guidance" }));
    const expectScreenPadding = async () => {
      const body = context.canvasElement.querySelector<HTMLElement>(".sb-stage-pane [data-screen-body]");
      await expect(body).not.toBeNull();
      await expect(Number.parseFloat(getComputedStyle(body!).paddingInlineStart)).toBeGreaterThan(0);
    };
    // the settings tab lists each question as a row; a row opens the question's own screen.
    const setting = async (question: string) => {
      const back = canvas.queryByRole("button", { name: "back to settings" });
      if (back) await context.userEvent.click(back);
      const existing = canvas.queryByRole("group", { name: question });
      if (existing) return existing;
      await context.userEvent.click(
        await canvas.findByRole("button", { name: new RegExp(`^${question}`) }),
      );
      return canvas.findByRole("group", { name: question });
    };
    const answer = (group: HTMLElement, option: string) =>
      within(group).getByRole("radio", { name: new RegExp(`^${option}`) });
    const trigger = await canvas.findByRole("button", { name: /set up your identity/i });
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await expect(trigger.querySelector(".hx-panel-toolbar__avatar")).toHaveAttribute(
      "data-glyph",
      "",
    );
    await expect(trigger.querySelector(".hx-panel-toolbar__presence")).toHaveAttribute(
      "data-presence",
      "offline",
    );
    await expect(
      await canvas.findByRole("heading", { name: "set up your identity" }),
    ).toBeVisible();
    await expectScreenPadding();
    await expect(guide.getByRole("heading", { name: "set up an identity" })).toBeVisible();
    await expect(guide.getByRole("status")).toHaveTextContent(
      "identity setup can create or link a profile",
    );
    await expect(guide.queryByRole("button", { name: "open panel" })).not.toBeInTheDocument();
    await expect(guide.queryByRole("button", { name: "show me" })).not.toBeInTheDocument();

    await context.userEvent.click(canvas.getByRole("button", { name: "create an identity" }));
    await expect(canvas.getByRole("heading", { name: "set up your profile" })).toBeVisible();
    await expectScreenPadding();
    await context.userEvent.type(canvas.getByRole("textbox", { name: "display name" }), "nancy");
    await context.userEvent.click(canvas.getByRole("button", { name: "continue" }));
    await context.userEvent.click(canvas.getByRole("button", { name: "create identity" }));
    await waitFor(() =>
      expect(guide.getByRole("status")).toHaveTextContent("identity setup!"),
    );
    await expect(await canvas.findByRole("tab", { name: /friends/i })).toBeVisible();
    await withPreviewWidth(1000, async () => {
      await expect(await canvas.findByRole("button", { name: t("panel-workspace-expand") })).toBeVisible();
    });

    await context.userEvent.click(guide.getByRole("button", { name: "next" }));
    await expect(
      await guide.findByRole("heading", { name: "optionally link an existing identity" }),
    ).toBeVisible();
    await context.userEvent.click(
      await canvas.findByRole("button", { name: "link to an existing identity" }),
    );
    await expectScreenPadding();
    await context.userEvent.click(
      await guide.findByRole("button", { name: "send offer to existing device" }),
    );
    await guide.findByRole("button", { name: "confirm on existing device" });
    await context.userEvent.click(canvas.getByRole("button", { name: "cancel" }));
    await context.userEvent.click(
      await canvas.findByRole("button", { name: "link to an existing identity" }),
    );
    await context.userEvent.click(
      await guide.findByRole("button", { name: "send offer to existing device" }),
    );
    const confirmExisting = await guide.findByRole("button", {
      name: "confirm on existing device",
    });
    const words = guide.getByText(/existing device words:/).querySelector("code")?.textContent;
    if (!words) throw new Error("existing device words are missing");
    await expect(canvas.getByText(words, { selector: "code.hx-device-code" })).toBeVisible();
    await context.userEvent.click(confirmExisting);
    await context.userEvent.click(canvas.getByRole("button", { name: "the words match" }));
    await waitFor(() =>
      expect(guide.getByRole("status")).toHaveTextContent("sample identity is linked"),
    );
    await expect(canvas.getAllByRole("heading", { level: 2, name: "nancy" })).toHaveLength(1);

    await context.userEvent.click(guide.getByRole("button", { name: "next" }));
    await expect(await guide.findByRole("heading", { name: "add a friend" })).toBeVisible();
    const peerId = await waitFor(() => canvas.getByRole("textbox", { name: /their ID/i }), {
      timeout: 4000,
    });
    const introduction = canvas.getByRole("textbox", { name: /introduction/i });
    await expect(peerId).toHaveValue("");
    await expect(introduction).toHaveValue("");
    await context.userEvent.click(guide.getByRole("button", { name: /^sluggo$/ }));
    await expect(peerId).toHaveValue(cast.sluggo.key);
    await expect(introduction).toHaveValue("hello sluggo, let's connect.");
    await context.userEvent.click(canvas.getByRole("button", { name: "send request" }));
    await waitFor(() =>
      expect(guide.getByRole("status")).toHaveTextContent("request sent to sluggo"),
    );
    await context.userEvent.click(await guide.findByRole("button", { name: "sluggo accepts" }));
    await waitFor(() =>
      expect(guide.getByRole("status")).toHaveTextContent("sluggo accepted nancy's request"),
    );
    await expect(await guide.findByRole("button", { name: "sluggo accepted" })).toBeDisabled();
    await context.userEvent.click(guide.getByRole("button", { name: "previous" }));
    await context.userEvent.click(guide.getByRole("button", { name: "next" }));
    await context.userEvent.click(guide.getByRole("button", { name: "sluggo" }));
    await context.userEvent.click(guide.getByRole("button", { name: "send request to sluggo" }));
    await waitFor(() =>
      expect(guide.getByRole("status")).toHaveTextContent("request sent to sluggo"),
    );
    await context.userEvent.click(await guide.findByRole("button", { name: "sluggo declines" }));
    await waitFor(() =>
      expect(guide.getByRole("status")).toHaveTextContent("sluggo declined nancy's request"),
    );
    await expect(await guide.findByRole("button", { name: "sluggo declined" })).toBeDisabled();

    await context.userEvent.click(guide.getByRole("button", { name: "next" }));
    await expect(await guide.findByRole("heading", { name: "groups" })).toBeVisible();
    await context.userEvent.type(
      await canvas.findByRole("textbox", { name: "group name" }),
      "listening club",
    );
    await context.userEvent.click(canvas.getByRole("button", { name: "create group" }));
    await waitFor(() =>
      expect(guide.getByRole("status")).toHaveTextContent("sample group was created"),
    );
    await context.userEvent.click(
      await canvas.findByRole("button", { name: /open .*listening club/i }),
    );
    await context.userEvent.click(canvas.getByRole("button", { name: "invite someone" }));
    await context.userEvent.click(canvas.getByRole("button", { name: "send invite" }));
    await waitFor(() => expect(guide.getByRole("status")).toHaveTextContent("sluggo was invited"));

    await context.userEvent.click(guide.getByRole("button", { name: "next" }));
    await expect(await guide.findByRole("heading", { name: "conversation" })).toBeVisible();
    const nancyPane = canvas.getByRole("heading", { level: 2, name: "nancy" }).closest("section");
    if (!nancyPane) throw new Error("conversation pane is missing");
    await expect(
      canvas.queryByRole("heading", { level: 2, name: "sluggo" }),
    ).not.toBeInTheDocument();
    const nancyChat = within(nancyPane);
    await context.userEvent.type(
      nancyChat.getByRole("textbox", { name: "message" }),
      "see you at six{Enter}",
    );
    await waitFor(() =>
      expect(guide.getByRole("status")).toHaveTextContent("nancy's sample message was delivered"),
    );
    await expect(
      await nancyChat.findByText(
        storyTranslator(context.globals.locale)("chat-read-by", { name: "sluggo" }),
      ),
    ).toBeVisible();
    await context.userEvent.click(guide.getByRole("button", { name: "sluggo sends a message" }));
    await waitFor(() =>
      expect(guide.getByRole("status")).toHaveTextContent("sluggo's sample message was delivered"),
    );
    await expect(await nancyChat.findByText("see you there")).toBeVisible();
    const reaction = nancyPane.querySelector<HTMLButtonElement>(
      '[data-message-id="c2"] .hx-chat-reactions__chip',
    );
    if (!reaction) throw new Error("sample reaction is missing");
    await context.userEvent.click(reaction);
    await expect(guide.getByRole("status")).toHaveTextContent("nancy added a sample reaction");
    await context.userEvent.type(
      nancyChat.getByRole("textbox", { name: "message" }),
      "one more note{Enter}",
    );
    await expect(guide.getByRole("status")).toHaveTextContent("nancy's sample message is queued");
    await context.userEvent.click(guide.getByRole("button", { name: "next" }));
    await expect(await guide.findByRole("heading", { name: "group conversation" })).toBeVisible();
    await context.userEvent.type(
      await canvas.findByRole("textbox", { name: "message" }),
      "who is bringing the deck?{Enter}",
    );
    await waitFor(
      () => expect(guide.getByRole("status")).toHaveTextContent("nancy's message was delivered"),
      { timeout: 3000 },
    );
    await waitFor(
      () => expect(guide.getByRole("status")).toHaveTextContent(/replied|reacted|nobody answered/),
      { timeout: 4000 },
    );
    await context.userEvent.click(guide.getByRole("button", { name: "next" }));
    await expect(await guide.findByRole("heading", { name: "linked devices" })).toBeVisible();
    await delay(900, new AbortController().signal);
    await expect(guide.getByRole("status")).not.toHaveTextContent("sample message");
    await context.userEvent.click(await canvas.findByRole("button", { name: "link a device" }));
    await context.userEvent.click(canvas.getByRole("button", { name: "the words match" }));
    await expect(guide.getByRole("status")).toHaveTextContent("sample linking words match");
    await context.userEvent.click(canvas.getByRole("button", { name: /open .*phone/i }));
    await context.userEvent.click(canvas.getByRole("button", { name: "remove" }));
    await context.userEvent.click(canvas.getByRole("button", { name: "continue" }));
    await context.userEvent.click(canvas.getByRole("checkbox", { name: "yes, i understand this" }));
    await context.userEvent.click(canvas.getByRole("button", { name: "confirm removal" }));
    await expect(guide.getByRole("status")).toHaveTextContent("sample device was removed");

    await context.userEvent.click(guide.getByRole("button", { name: "next" }));
    await expect(await guide.findByRole("heading", { name: "app connections" })).toBeVisible();
    await context.userEvent.click(await canvas.findByRole("button", { name: "grant access" }));
    await expect(guide.getByRole("status")).toHaveTextContent("sample app access: granted");
    await context.userEvent.click(canvas.getByRole("button", { name: /open .*record club player/i }));
    await context.userEvent.click(
      canvas.getByRole("button", { name: /revoke .*record club player/i }),
    );
    await expect(guide.getByRole("status")).toHaveTextContent("sample app access was revoked");

    await context.userEvent.click(guide.getByRole("button", { name: "next" }));
    await expect(await guide.findByRole("heading", { name: "cross-app inbox" })).toBeVisible();
    await expect(canvas.getAllByRole("heading", { level: 2, name: /nancy/ })).toHaveLength(1);
    await expect(
      canvas.queryByRole("heading", { level: 2, name: /sluggo/ }),
    ).not.toBeInTheDocument();
    await context.userEvent.click(guide.getByRole("button", { name: "sluggo shares a mix" }));
    await context.userEvent.click(
      guide.getByRole("button", { name: "fritzi sends an unknown item" }),
    );
    const inert = canvas.getByText("this version cannot open it").closest("li");
    if (!inert) throw new Error("sample unknown inbox item is missing");
    await expect(within(inert).queryByRole("button")).not.toBeInTheDocument();
    await context.userEvent.click(canvas.getByRole("button", { name: "open" }));
    await expect(guide.getByRole("status")).toHaveTextContent("a sample inbox action was selected");
    await context.userEvent.click(guide.getByRole("button", { name: "next" }));
    await expect(await guide.findByRole("heading", { name: "your profile" })).toBeVisible();
    await expect(await canvas.findByRole("region", { name: "profile" })).toBeVisible();
    await expect(canvas.getByRole("tab", { name: "settings" })).toHaveAttribute("aria-selected", "true");
    await withPreviewWidth(1000, async () => {
      await context.userEvent.click(await canvas.findByRole("button", { name: t("panel-workspace-expand") }));
      const dialog = await within(context.canvasElement.ownerDocument.body).findByRole("dialog", { name: t("panel-workspace") });
      await context.userEvent.click(within(dialog).getByRole("button", { name: t("panel-workspace-leave") }));
      await expect(await canvas.findByRole("region", { name: "profile" })).toBeVisible();
    });
    await context.userEvent.click(canvas.getByRole("button", { name: "show QR code" }));
    const qr = (await within(context.canvasElement.ownerDocument.body).findByRole("img", { name: "my profile QR code" })) as HTMLImageElement;
    await waitFor(() => expect(qr.naturalWidth).toBeGreaterThan(0));
    // the lightbox draws a large image; scan it at a phone-camera size.
    const scanned = await QrScanner.scanImage(qr, {
      returnDetailedScanResult: true,
      scanRegion: { x: 0, y: 0, width: qr.naturalWidth, height: qr.naturalHeight, downScaledWidth: 400, downScaledHeight: 400 },
    });
    expect(scanned.data).toMatch(/^ed25519-v1:/u);
    await context.userEvent.click(within(context.canvasElement.ownerDocument.body).getByRole("button", { name: "close QR code" }));
    await context.userEvent.click(canvas.getByRole("button", { name: /^edit$/ }));
    const name = canvas.getByRole("textbox", { name: "display name" });
    await context.userEvent.clear(name);
    await context.userEvent.type(name, "nancy example");
    const avatarInput = context.canvasElement.querySelector<HTMLInputElement>(
      ".hx-avatar-picker__input",
    );
    if (!avatarInput) throw new Error("avatar input is missing");
    const image = await (await fetch(linkCode.qr)).blob();
    await context.userEvent.upload(
      avatarInput,
      new File([image], "avatar.png", { type: "image/png" }),
    );
    await waitFor(() => expect(canvas.getByRole("img", { name: /avatar preview/i })).toBeVisible());
    await context.userEvent.click(canvas.getByRole("button", { name: "save profile" }));
    await waitFor(() =>
      expect(guide.getByRole("status")).toHaveTextContent("sample profile was updated"),
    );
    await waitFor(() => {
      const profileImage = context.canvasElement.querySelector<HTMLImageElement>(
        ".hx-profile-tab .hx-person__avatar img",
      );
      const triggerImage = context.canvasElement.querySelector<HTMLImageElement>(
        ".hx-panel-toolbar__avatar img",
      );
      expect(profileImage?.getAttribute("src")).toBeTruthy();
      expect(triggerImage?.getAttribute("src")).toBe(profileImage?.getAttribute("src"));
    });

    await context.userEvent.click(guide.getByRole("button", { name: "next" }));
    await waitFor(() =>
      expect(canvas.getByRole("tab", { name: /settings/i })).toHaveAttribute(
        "aria-selected",
        "true",
      ),
    );
    await context.userEvent.click(answer(await setting("who can see me online"), "nobody"));
    await waitFor(() =>
      expect(guide.getByRole("status")).toHaveTextContent("online visibility changed to nobody"),
    );
    await context.userEvent.click(guide.getByRole("button", { name: "next" }));
    await waitFor(() =>
      expect(canvas.getByRole("tab", { name: /settings/i })).toHaveAttribute(
        "aria-selected",
        "true",
      ),
    );
    const reachability = await setting("who can reach this device");
    await expect(answer(reachability, "friends")).toBeChecked();
    for (const person of ["fritzi", "rollo", "butch", "irma"]) {
      await waitFor(() => expect(guide.getByRole("button", { name: person })).toBeEnabled());
    }
    await context.userEvent.click(answer(reachability, "nobody"));
    await waitFor(() => expect(guide.getByRole("button", { name: "fritzi" })).toBeDisabled());
    await expect(guide.getByText(/sample requests are unavailable/)).toBeVisible();
    await expect(guide.getByRole("button", { name: "rollo" })).toBeDisabled();
    await context.userEvent.click(answer(await setting("who can reach this device"), "friends"));
    await waitFor(() => expect(guide.getByRole("button", { name: "fritzi" })).toBeEnabled());
    await context.userEvent.click(guide.getByRole("button", { name: "fritzi" }));
    await waitFor(() =>
      expect(guide.getByRole("status")).toHaveTextContent("fritzi's request arrived"),
    );
    const fritzi = canvas.getByRole("article", { name: /fritzi/i });
    await context.userEvent.click(within(fritzi).getByRole("button", { name: "accept" }));
    await waitFor(() =>
      expect(guide.getByRole("status")).toHaveTextContent("fritzi's request was accepted"),
    );
    await expect(guide.getByRole("button", { name: "fritzi · accepted" })).toBeDisabled();
    await context.userEvent.click(canvas.getByRole("tab", { name: "settings" }));
    await context.userEvent.click(answer(await setting("who can reach this device"), "everyone"));
    await waitFor(() =>
      expect(guide.getByRole("status")).toHaveTextContent("reachability changed to open"),
    );
    await context.userEvent.click(guide.getByRole("button", { name: "rollo" }));
    await waitFor(() =>
      expect(guide.getByRole("status")).toHaveTextContent("rollo's request arrived"),
    );
    const rollo = await canvas.findByRole("article", { name: /rollo/i });
    await context.userEvent.click(within(rollo).getByRole("button", { name: "decline" }));
    await waitFor(() =>
      expect(guide.getByRole("status")).toHaveTextContent("rollo's request was declined"),
    );
    await expect(guide.getByRole("button", { name: "rollo · declined" })).toBeDisabled();
    for (const person of ["butch", "irma"]) {
      await waitFor(() => expect(guide.getByRole("button", { name: person })).toBeEnabled());
      await context.userEvent.click(guide.getByRole("button", { name: person }));
      await waitFor(() =>
        expect(guide.getByRole("status")).toHaveTextContent(`${person}'s request arrived`),
      );
      await expect(await canvas.findByRole("article", { name: new RegExp(person) })).toBeVisible();
    }
  }),
};
