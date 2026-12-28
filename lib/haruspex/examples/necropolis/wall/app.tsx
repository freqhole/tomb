import { createEffect, createSignal, onCleanup, Show, untrack, type JSX } from "solid-js";
import { AccentPicker } from "../../../ts/src/solid/ui/profile/accent-picker.jsx";
import { Badge } from "../../../ts/src/solid/ui/primitives/badge/index.jsx";
import { Tooltip } from "../../../ts/src/solid/ui/primitives/tooltip/index.jsx";
import { BLACK, createBoard } from "./board.ts";
import { wallActions, wallRole, type WallAppData, type WallView } from "./client.ts";
import type { WallConnectResult, WallShare } from "./haruspex.ts";
import { messages } from "./messages.ts";
import { Wall } from "./wall.tsx";

export interface WallConnection {
  /** the wall this identity already asked to join. */
  wall?: string;
  /** the cast host's wall link, read from `.data/cast/links.json` in local development. */
  castLink?: string;
  /** connect to `castLink` without asking; true until this identity has tried once. */
  auto?: boolean;
  connect(link: string): Promise<WallConnectResult>;
  /** forget the wall and close its client; the connect card returns. */
  disconnect(): void;
}

/**
 * the necropolis page: a toolbar of wall controls with `account` at its end, and the wall
 * filling the rest of the window. without `data` the logo shows read-only beside `connection`.
 */
export function WallApp(props: { data?: WallAppData; connection?: WallConnection; share?: WallShare; account?: JSX.Element }) {
  const [view, setView] = createSignal<WallView>();
  const [color, setColor] = createSignal(BLACK);
  const [status, setStatus] = createSignal("");
  const preview = createBoard("logo", 0, crypto.getRandomValues(new Uint32Array(1))[0]);
  const live = () => props.data;
  const report = (error: unknown) => setStatus(error instanceof Error ? error.message : String(error));
  const run = (op: Promise<WallView>) => op.then(setView, report);
  const actions = () => {
    const data = live();
    return data && wallActions(data, () => view()!);
  };

  createEffect(() => {
    const data = live();
    if (!data) return setView(undefined);
    onCleanup(data.subscribe(setView));
    void run(data.apply({ kind: "view" }));
  });
  createEffect(() => { const notice = view()?.notice; if (notice) setStatus(notice); });

  const [connecting, setConnecting] = createSignal<string>();
  const [connected, setConnected] = createSignal("");
  const connect = async (connection: WallConnection, link: string) => {
    setConnecting(link === connection.castLink ? messages.connectingCast : messages.connecting);
    const result = await connection.connect(link).catch((error: unknown) =>
      ({ ok: false, reason: "knock", detail: String(error) }) as const);
    setConnecting(undefined);
    setConnected(result.ok ? messages.waiting : messages.connectFailed[result.reason](result.detail ?? ""));
  };
  createEffect(() => {
    const connection = props.connection;
    if (connection?.auto && connection.castLink && !untrack(connecting)) void connect(connection, connection.castLink);
  });

  const rename = (input: HTMLInputElement) => {
    const name = input.value.trim();
    if (!name || name === view()?.name) input.value = view()?.name ?? "";
    else void run(actions()!.rename(name));
  };
  return <div class="necro-app">
    <header class="necro-app__toolbar">
      <div class="necro-app__title">
        <Show when={view()} fallback={<h1 class="necro-app__name">{messages.appName}</h1>}>{current => <>
          <Show when={current().canReset} fallback={<h1 class="necro-app__name">{current().name}</h1>}>
            <h1 class="necro-app__heading">{current().name}</h1>
            <input class="necro-app__name necro-app__name--edit" aria-label={messages.wallName} value={current().name}
              maxLength={64} onChange={event => rename(event.currentTarget)}
              onKeyDown={event => { if (event.key === "Enter") event.currentTarget.blur(); }} />
          </Show>
          <Show when={wallRole(current()) === "viewer"}
            fallback={<Badge tone="accent">{messages.role[wallRole(current())]}</Badge>}>
            <Tooltip variant="ghost" class="necro-app__role" description={messages.viewerHint} placement="bottom">
              <Badge>{messages.role.viewer}</Badge>
            </Tooltip>
          </Show>
        </>}</Show>
        <Show when={connecting()}>{label => <p class="necro-app__progress" role="status">{label()}</p>}</Show>
      </div>
      <div class="necro-app__controls">
        <Show when={view()?.canPaint}>
          <AccentPicker value={color()} onChange={value => setColor(value || BLACK)} />
        </Show>
        <Show when={view()?.canReset}>
          <button type="button" class="hx-button hx-button--secondary" onClick={() => void run(actions()!.reset("black"))}>{messages.clear}</button>
          <button type="button" class="hx-button hx-button--secondary" onClick={() => void run(actions()!.reset("logo"))}>{messages.restore}</button>
        </Show>
        <Show when={view()?.canShare}>
          <button type="button" class="hx-button hx-button--secondary" onClick={event => {
            if (props.share) props.share.open(event.currentTarget);
            else setStatus(messages.shareUnavailable);
          }}>{messages.share}</button>
        </Show>
        <Show when={props.connection?.wall ? props.connection : undefined}>{connection =>
          <button type="button" class="hx-button hx-button--secondary" onClick={() => {
            connection().disconnect();
            setConnected("");
            setStatus("");
          }}>{messages.disconnect}</button>}
        </Show>
      </div>
      <div class="necro-app__account">{props.account}</div>
    </header>
    <main class="necro-app__stage">
      <Show when={!view() && props.connection}>{connection =>
        <ConnectCard connection={connection()} busy={connecting() !== undefined}
          message={connected() || (connection().wall ? messages.waiting : "")}
          connect={link => void connect(connection(), link)} />}
      </Show>
      <Show when={view()} fallback={<Wall board={preview} color={color()} />}>{current =>
        <Wall board={current().board} color={color()}
          onPaint={current().canPaint ? (x, y, paint) => void run(actions()!.paint(x, y, paint)) : undefined} />}
      </Show>
      <p class="necro-app__status" role="status">{status()}</p>
    </main>
  </div>;
}

function ConnectCard(props: { connection: WallConnection; busy: boolean; message: string; connect(link: string): void }) {
  return <section class="necro-app__connect" aria-labelledby="necro-connect-heading">
    <h2 id="necro-connect-heading" class="necro-app__connect-heading">
      {props.connection.wall ? messages.waitingHeading : messages.connectHeading}
    </h2>
    <Show when={props.connection.castLink}>{link =>
      <button type="button" class="hx-button hx-button--primary" disabled={props.busy} onClick={() => props.connect(link())}>
        {messages.connectCast}
      </button>}
    </Show>
    <form class="necro-app__connect-form" onSubmit={event => {
      event.preventDefault();
      const input = event.currentTarget.elements.namedItem("link") as HTMLInputElement;
      if (input.value.trim()) props.connect(input.value);
    }}>
      <input name="link" class="necro-app__link" aria-label={messages.linkLabel} placeholder={messages.linkPlaceholder}
        autocomplete="off" spellcheck={false} />
      <button type="submit" class="hx-button hx-button--secondary" disabled={props.busy}>{messages.connect}</button>
    </form>
    <p class="necro-app__connect-status" aria-live="polite">{props.message}</p>
  </section>;
}
