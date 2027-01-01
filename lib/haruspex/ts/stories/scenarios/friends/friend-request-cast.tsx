import { cast, expectScenarioPasses, runScenario, settleScenario } from "@freqhole/haruspex/testing";
import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { createPanelScenarioControls } from "../panel/scenario-controls";
import type { SocialScenarioWorld } from "./scenario-world";
import "../../_stage/scenario-surface.css";

type Snapshot = Awaited<ReturnType<SocialScenarioWorld["peers"]["nancy"]["snapshot"]>>;
const incomingVisitors = ["fritzi", "rollo", "butch", "irma"] as const;
type Visitor = "sluggo" | (typeof incomingVisitors)[number];

function waitForRequest(
  world: SocialScenarioWorld,
  name: Visitor,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let finished = false;
    let unsubscribe = () => {};
    const finish = (error?: unknown) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      unsubscribe();
      signal.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve();
    };
    const abort = () => finish(new DOMException("scenario action cancelled", "AbortError"));
    const check = () => {
      void world.peers.nancy.snapshot().then((snapshot) => {
        if (snapshot.requests.outgoing.some((request) => request.person.id === cast[name].key))
          finish();
      }, finish);
    };
    const timer = setTimeout(() => finish(new Error(`request to ${name} did not appear`)), 8000);
    if (signal.aborted) {
      finish(new DOMException("scenario action cancelled", "AbortError"));
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    unsubscribe = world.peers.nancy.subscribe(check);
    check();
  });
}

export function FriendRequestCast(props: {
  world: SocialScenarioWorld;
  panel: () => HTMLElement | undefined;
  mode: "outgoing" | "incoming";
  onStart?: () => void;
  onStatus: (message: string) => void;
  onBusy?: (busy: boolean) => void;
  onTask?: (task: Promise<void>) => void;
}) {
  const [snapshot, setSnapshot] = createSignal<Snapshot>();
  const [selected, setSelected] = createSignal<Visitor>();
  const [manualOutcome, setManualOutcome] = createSignal<"accepted" | "declined">();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const { control, find, openAddFriend, openTab } = createPanelScenarioControls(props.panel, (element) =>
    element.click(),
  );
  let operation: AbortController | undefined;
  let disposed = false;
  let writing = false;
  let revision = 0;
  const refresh = () => {
    const current = ++revision;
    void props.world.peers.nancy
      .snapshot()
      .then((value) => {
        if (!disposed && current === revision) setSnapshot(value);
      })
      .catch((cause) => {
        if (!disposed) {
          console.error("could not load friend request scenario", cause);
          setError(String(cause));
        }
      });
  };
  onMount(() => {
    const root = props.panel();
    const input = (event: Event) => {
      if (
        !writing &&
        event.target instanceof HTMLInputElement &&
        event.target.dataset.tour === "friend-id" &&
        selected() &&
        event.target.value !== cast[selected()!].key
      )
        setSelected(undefined);
    };
    root?.addEventListener("input", input);
    const unsubscribe = props.world.peers.nancy.subscribe(refresh);
    refresh();
    onCleanup(() => {
      disposed = true;
      operation?.abort();
      unsubscribe();
      root?.removeEventListener("input", input);
    });
  });
  const run = (action: (signal: AbortSignal) => Promise<void>) => {
    if (busy()) return;
    props.onStart?.();
    const controller = (operation = new AbortController());
    setBusy(true);
    props.onBusy?.(true);
    setError(undefined);
    const task = action(controller.signal)
      .catch((cause) => {
        if (disposed || (cause instanceof DOMException && cause.name === "AbortError")) return;
        console.error("friend request scenario action failed", cause);
        setError(cause instanceof Error ? cause.message : String(cause));
        props.onStatus("the sample action could not continue.");
      })
      .finally(() => {
        if (!disposed) {
          setBusy(false);
          props.onBusy?.(false);
        }
      });
    props.onTask?.(task);
  };
  const choose = (name: Visitor) =>
    run(async (signal) => {
      await openTab("friends", signal);
      if (!props.panel()?.querySelector('[data-tour="friend-id"]'))
        await openAddFriend(signal);
      const input = await control("friend-id", signal);
      if (!(input instanceof HTMLInputElement)) throw new Error("friend ID field is not an input");
      if (selected() !== name || input.value !== cast[name].key) {
        const intro = await control("friend-introduction", signal);
        if (!(intro instanceof HTMLTextAreaElement))
          throw new Error("introduction field is not a text area");
        writing = true;
        try {
          input.value = cast[name].key;
          input.dispatchEvent(new Event("input", { bubbles: true }));
          intro.value = `hello ${name}, let's connect.`;
          intro.dispatchEvent(new Event("input", { bubbles: true }));
        } finally {
          writing = false;
        }
        setSelected(name);
        props.onStatus(`${name}'s peer ID and an introduction are ready.`);
        return;
      }
      props.onStatus(`sending a request to ${name}`);
      const submit = await control("send-friend-request", signal);
      const sent = waitForRequest(props.world, name, signal);
      submit.click();
      await sent;
      await settleScenario(props.world.env);
      await openTab("inbox", signal);
      props.onStatus(`request sent to ${name}.`);
    });
  const receive = (name: Visitor) =>
    run(async (signal) => {
      const before = await props.world.peers.nancy.snapshot();
      if (signal.aborted) return;
      if (before.reachability === "nobody") {
        props.onStatus("sample requests are unavailable while reachability is set to nobody.");
        return;
      }
      expectScenarioPasses(await runScenario({
        name: `${name} sends a request`,
        cast: [name, "nancy"],
        steps: [{ peer: name, do: "addFriend", args: { to: "nancy" } }, { settle: true }],
      }, props.world.env));
      if (signal.aborted) return;
      const current = await props.world.peers.nancy.snapshot();
      if (signal.aborted) return;
      const arrived = current.requests.incoming.some(
        (request) => request.person.id === cast[name].key,
      );
      revision++;
      setSnapshot(current);
      await openTab("inbox", signal);
      if (arrived) await find(`article[aria-label*="${name}"]`, signal);
      props.onStatus(arrived ? `${name}'s request arrived.` : `${name}'s request has not arrived.`);
    });
  const respond = (name: Visitor, response: "accept" | "decline") =>
    run(async (signal) => {
      await settleScenario(props.world.env);
      if (signal.aborted) return;
      expectScenarioPasses(await runScenario({
        name: `${name} answers a request`,
        cast: [name, "nancy"],
        steps: [
          { peer: name, do: response === "accept" ? "acceptRequest" : "declineRequest", args: { from: "nancy" } },
          { settle: true },
        ],
      }, props.world.env));
      if (signal.aborted) return;
      const current = await props.world.peers[name].snapshot();
      const expected = response === "accept" ? "accepted" : "declined";
      if (
        !current.requests.incoming.some(
          (request) => request.person.id === cast.nancy.key && request.status === expected,
        )
      ) {
        throw new Error(`${name}'s response did not appear in their sample requests`);
      }
      setManualOutcome(expected);
      await openTab("inbox", signal);
      props.onStatus(`${name} ${expected} nancy's request.`);
    });
  const name = "sluggo";
  const outgoing = () =>
    snapshot()?.requests.outgoing.find((request) => request.person.id === cast[name].key);
  const requested = () =>
    Boolean(
      outgoing() ||
      snapshot()?.friends.groups.some((group) =>
        group.friends.some((friend) => friend.person.id === cast[name].key),
      ),
    );
  const incoming = (person: Visitor) =>
    snapshot()?.requests.incoming.find((request) => request.person.id === cast[person].key);
  return (
    <div class="sb-scenario-cast" aria-label="sample people">
      <p>{props.mode === "outgoing" ? "person:" : "simulate request from:"}</p>
      <Show when={error()}>{(message) => <p role="alert">{message()}</p>}</Show>
      <Show when={props.mode === "incoming" && snapshot()?.reachability === "nobody"}>
        <p>sample requests are unavailable while who can reach me is set to nobody.</p>
      </Show>
      <div class="sb-scenario-actions">
        <Show
          when={props.mode === "incoming"}
          fallback={
            <Show
              when={outgoing()?.status === "pending" && !manualOutcome()}
              fallback={
                <button
                  type="button"
                  class="hx-button hx-button--secondary"
                  disabled={busy() || !snapshot() || requested()}
                  onClick={() => choose(name)}
                >
                  {manualOutcome() || outgoing()?.status
                    ? `${name} ${manualOutcome() ?? outgoing()?.status}`
                    : selected() === name
                      ? `send request to ${name}`
                      : name}
                </button>
              }
            >
              <button
                type="button"
                class="hx-button hx-button--secondary"
                disabled={busy()}
                onClick={() => respond(name, "accept")}
              >
                {name} accepts
              </button>
              <button
                type="button"
                class="hx-button hx-button--secondary"
                disabled={busy()}
                onClick={() => respond(name, "decline")}
              >
                {name} declines
              </button>
            </Show>
          }
        >
          <For each={incomingVisitors}>
            {(person) => (
              <button
                type="button"
                class="hx-button hx-button--secondary"
                disabled={
                  busy() ||
                  !snapshot() ||
                  snapshot()?.reachability === "nobody" ||
                  Boolean(incoming(person))
                }
                onClick={() => receive(person)}
              >
                {incoming(person) ? `${person} · ${incoming(person)?.status}` : person}
              </button>
            )}
          </For>
        </Show>
      </div>
    </div>
  );
}
