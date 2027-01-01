import { createEffect, createSignal, For, onCleanup, Show, untrack, type JSX } from "solid-js";
import { useT } from "../../../ts/src/solid/ui/i18n/context.jsx";
import { AccentPicker } from "../../../ts/src/solid/ui/profile/accent-picker.jsx";
import { Badge } from "../../../ts/src/solid/ui/primitives/badge/index.jsx";
import { IconButton } from "../../../ts/src/solid/ui/primitives/icon-button/index.jsx";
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
  joinInvite(): void;
  /** forget the wall and close its client; the connect card returns. */
  disconnect(): void;
}

/**
 * the necropolis page: a toolbar of wall controls with `account` at its end, and the wall
 * filling the rest of the window. without `data` the logo shows read-only, unless the connect card
 * for `connection` shows alone.
 */
export function WallApp(props: {
  data?: WallAppData; connection?: WallConnection; share?: WallShare; account?: JSX.Element;
  selection?: {
    active?: string;
    failed: boolean;
    walls: readonly { authority: string; name: string }[];
    select(authority: string): void;
    retry(): void;
  };
}) {
  const [view, setView] = createSignal<WallView>();
  const [color, setColor] = createSignal(BLACK);
  const [status, setStatus] = createSignal("");
  const preview = createBoard("logo", 0, crypto.getRandomValues(new Uint32Array(1))[0]);
  const live = () => props.data;
  const unavailable = () => !view() && (props.selection?.failed || !!status());
  let binding = 0;
  const run = (op: Promise<WallView>) => {
    const data = live();
    const current = binding;
    const active = () => binding === current && live() === data;
    return op.then(
      next => { if (active()) setView(next); },
      error => { if (active()) setStatus(error instanceof Error ? error.message : String(error)); },
    );
  };
  const actions = () => {
    const data = live();
    return data && wallActions(data, () => view()!);
  };

  createEffect(() => {
    const data = live();
    setView(undefined);
    setStatus("");
    if (!data) return;
    const current = ++binding;
    const stop = data.subscribe(next => {
      if (binding === current && live() === data) setView(next);
    });
    onCleanup(() => { binding++; stop(); });
    void run(data.apply({ kind: "view" }));
  });
  createEffect(() => { const notice = view()?.notice; if (notice) setStatus(notice); });

  const [connecting, setConnecting] = createSignal<string>();
  const [connected, setConnected] = createSignal("");
  const connect = async (connection: WallConnection, link: string) => {
    setConnecting(messages.connectingCast);
    const result = await connection.connect(link).catch((error: unknown) =>
      ({ ok: false, reason: "knock", detail: String(error) }) as const);
    setConnecting(undefined);
    setConnected(result.ok ? "" : messages.connectFailed[result.reason](result.detail ?? ""));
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
  const connectCard = () =>
    !view() && (!props.selection?.active || props.selection.active === props.connection?.wall) && props.connection;
  return <div class="necro-app">
    <header class="necro-app__toolbar">
      <div class="necro-app__title">
        <Show when={props.selection && props.selection.walls.length > 1 ? props.selection : undefined}>{selection =>
          <select class="hx-button hx-button--secondary" aria-label={messages.chooseWall}
            onChange={event => selection().select(event.currentTarget.value)}>
            <Show when={!selection().walls.some(wall => wall.authority === selection().active)}>
              <option disabled selected>{messages.waitingHeading}</option>
            </Show>
            <For each={selection().walls}>{wall =>
              <option value={wall.authority} selected={wall.authority === selection().active}>
                {wall.authority === selection().active ? view()?.name || wall.name : wall.name}
              </option>
            }</For>
          </select>
        }</Show>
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
        <Show when={props.selection?.active && unavailable()}>
          <button type="button" class="hx-button hx-button--secondary" onClick={() => {
            setStatus("");
            props.selection?.retry();
          }}>{messages.retryWall}</button>
        </Show>
        <Show when={view()?.canPaint}>
          <AccentPicker value={color()} onChange={value => setColor(value || BLACK)} />
        </Show>
        <Show when={view()?.canReset}>
          <IconButton variant="secondary" icon="eraser" label={messages.clear} title={messages.clear}
            onClick={() => void run(actions()!.reset("black"))} />
          <IconButton variant="secondary" icon="restore" label={messages.restore} title={messages.restore}
            onClick={() => void run(actions()!.reset("logo"))} />
        </Show>
        <Show when={view()?.canShare && props.share}>{share =>
          <button type="button" class="hx-button hx-button--secondary" onClick={event => share().open(event.currentTarget)}>{messages.share}</button>
        }</Show>
        <Show when={props.connection?.wall ? props.connection : undefined}>{connection =>
          <button type="button" class="hx-button hx-button--secondary" disabled={connecting() !== undefined} onClick={() => {
            connection().disconnect();
            setConnected("");
            setStatus("");
          }}>{messages.disconnect}</button>}
        </Show>
      </div>
      <div class="necro-app__account">{props.account}</div>
    </header>
    <main class="necro-app__stage">
      <Show when={connectCard()}>{connection =>
        <ConnectCard connection={connection()} busy={connecting() !== undefined}
          message={connected() || (connection().wall ? messages.waiting : "")}
          connect={link => void connect(connection(), link)} />}
      </Show>
      <Show when={view()} fallback={<Show when={!connectCard()}><Wall board={preview} color={color()} /></Show>}>{current =>
        <Wall board={current().board} color={color()}
          onPaint={current().canPaint ? (x, y, paint) => void run(actions()!.paint(x, y, paint)) : undefined} />}
      </Show>
      <p class="necro-app__status" role="status">
        {props.selection?.active && !view() ? unavailable() ? messages.offlineWall : messages.openingWall : status()}
      </p>
    </main>
  </div>;
}

function ConnectCard(props: { connection: WallConnection; busy: boolean; message: string; connect(link: string): void }) {
  const t = useT();
  return <section class="necro-app__connect" aria-labelledby="necro-connect-heading">
    <h2 id="necro-connect-heading" class="necro-app__connect-heading">
      {props.connection.wall ? messages.waitingHeading : messages.connectHeading}
    </h2>
    <Show when={props.connection.castLink}>{link =>
      <button type="button" class="hx-button hx-button--primary" disabled={props.busy} onClick={() => props.connect(link())}>
        {messages.connectCast}
      </button>}
    </Show>
    <button type="button" class="hx-button hx-button--secondary" disabled={props.busy} onClick={() => props.connection.joinInvite()}>
      {t("invite-join-title")}
    </button>
    <p class="necro-app__connect-status" aria-live="polite">{props.message}</p>
  </section>;
}
