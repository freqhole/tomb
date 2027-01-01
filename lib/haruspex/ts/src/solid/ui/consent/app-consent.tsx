import { createMemo, createSignal, For, Show } from "solid-js";
import { APP_DESCRIPTION_MAX_CHARS, validateAppDisplay } from "../../../inbox/app-display.js";
import type { ConnectedAppView, ConsentRequestView } from "../../../panel/view-models/consent.js";
import { useDateFormatter, useT } from "../i18n/context.jsx";
import { memorySource } from "../list/source.js";
import { VirtualList } from "../list/virtual-list.jsx";
import { ListSearch } from "../list-tools/list-search.jsx";
import { HxPresentationCard } from "../presentation/index.js";
import { EmptyState } from "../shared/empty-state.jsx";
import { ToggleRow } from "../settings/toggle-row.jsx";
import { useHostBack } from "../shared/host-back.jsx";
import { activateRow } from "../patterns/row/activate-row.js";
import { Row } from "../patterns/row/index.jsx";
import { BackButton, Badge, Icon } from "../primitives/index.js";

function Scopes(props: { read: readonly string[]; write: readonly string[]; expires: string }) {
  const t = useT();
  const date = useDateFormatter();
  const scopes = (list: readonly string[]) => list.join(", ") || t("consent-nothing");
  return (
    <>
      <p>{t("consent-read", { scopes: scopes(props.read) })}</p>
      <p>{t("consent-change", { scopes: scopes(props.write) })}</p>
      <p class="hx-flow__detail">{t("consent-expires", { when: date(props.expires) || props.expires })}</p>
    </>
  );
}

export interface AppConsentChoice {
  /** set when the app relays: whether to use it as one. */
  useRelay?: boolean;
}

export function AppConsent(props: {
  request: ConsentRequestView;
  onDecision: (decision: "granted" | "read-only" | "declined", choice?: AppConsentChoice) => void;
}) {
  const t = useT();
  const [useRelay, setUseRelay] = createSignal(true);
  const decide = (decision: "granted" | "read-only" | "declined") =>
    props.onDecision(decision, ...props.request.relay && decision !== "declined" ? [{ useRelay: useRelay() }] : []);
  const outcome = () => {
    const status = props.request.status;
    return status === "pending" ? undefined : t(`consent-outcome-${status}`);
  };
  return (
    <section class="hx-flow" aria-label={t("consent-region")}>
      <h2>{t("consent-asking", { app: props.request.app })}</h2>
      <p><strong>{props.request.app}</strong>: {props.request.reason}</p>
      <Scopes read={props.request.read} write={props.request.write} expires={props.request.expires} />
      <Show when={props.request.status === "pending"} fallback={<p role="status">{outcome()}</p>}>
        <Show when={props.request.relay}>
          <ToggleRow label={t("apps-relay-use")} checked={useRelay()} onChange={setUseRelay} />
        </Show>
        <div class="hx-actions">
          <button type="button" class="hx-button hx-button--secondary" onClick={() => decide("declined")}>{t("consent-decline")}</button>
          <Show when={props.request.read.length && props.request.write.length}>
            <button type="button" class="hx-button hx-button--secondary" onClick={() => decide("read-only")}>{t("consent-read-only")}</button>
          </Show>
          <button type="button" class="hx-button hx-button--primary" onClick={() => decide("granted")}>{t("consent-grant")}</button>
        </div>
      </Show>
    </section>
  );
}

const description = (app: ConnectedAppView) => {
  const chars = Array.from(app.description?.trim().replace(/\p{Cc}+/gu, " ") ?? "");
  return chars.length > APP_DESCRIPTION_MAX_CHARS ? `${chars.slice(0, APP_DESCRIPTION_MAX_CHARS - 1).join("").trimEnd()}…` : chars.join("");
};
const appCard = (app: ConnectedAppView) => ({
  name: app.app,
  ...(app.icon && validateAppDisplay({ icon: app.icon }).ok ? { picture: app.icon } : {}),
});

/** connected apps as a searchable list; a row opens the app's screen, where revoke lives. */
export function ConnectedApps(props: {
  apps: readonly ConnectedAppView[];
  onRevoke: (id: string) => void;
  onActivity?: (id: string, enabled: boolean) => void;
  onRelayUse?: (id: string, use: "use" | "off") => void;
}) {
  const t = useT();
  const date = useDateFormatter();
  const [query, setQuery] = createSignal("");
  const [openId, setOpenId] = createSignal<string>();
  const [lastOpened, setLastOpened] = createSignal<string>();
  let root: HTMLElement | undefined;
  const opened = () => props.apps.find(app => app.id === openId());
  const rows = createMemo(() => {
    const needle = query().trim().toLocaleLowerCase();
    return props.apps.filter(app => !needle || [app.app, app.description].some(text => text?.toLocaleLowerCase().includes(needle)));
  });
  const source = memorySource(rows);
  const chips = (app: ConnectedAppView) => [
    ...(app.read.length ? [t("consent-reads-chip", { scopes: app.read.join(", ") })] : []),
    ...(app.write.length ? [t("consent-changes-chip", { scopes: app.write.join(", ") })] : []),
  ];
  const back = () => {
    setOpenId(undefined);
    queueMicrotask(() => root?.querySelector<HTMLElement>('[aria-current="true"]')?.closest<HTMLElement>('[role="listitem"]')?.focus());
  };
  const hosted = useHostBack(() => !!opened(), () => ({ label: t("consent-back"), run: back }));
  return (
    <section ref={el => { root = el; }} class="hx-flow" data-back-layout aria-label={t("consent-connected-apps")}>
      <Show when={opened()} fallback={
        <>
          <h2>{t("consent-connected-apps")}</h2>
          <Show when={props.apps.length} fallback={<EmptyState title={t("consent-no-apps")} detail={t("consent-no-apps-detail")} />}>
            <ListSearch value={query()} onInput={setQuery} label={t("consent-search")} />
            <div onKeyDown={activateRow}>
              <VirtualList source={source} key={app => app.id} label={t("consent-connected-apps")}
                estimateSize={56} empty={<EmptyState title={t("consent-no-match")} />}>
                {row => {
                  const app = row();
                  return (
                    <Row class="hx-consent-app" label={t("consent-open-app", { app: app.app })} triggerTitle={app.app}
                      leading={<HxPresentationCard card={appCard(app)} avatarOnly />}
                      title={<span class="hx-consent-app__name">{app.app}</span>}
                      subtitle={<>
                        <Show when={description(app)}><span class="hx-consent-app__detail">{description(app)}</span></Show>
                        <span class="hx-consent-app__chips">
                          <For each={chips(app)}>{chip => <span title={chip}><Badge>{chip}</Badge></span>}</For>
                          <span>{t("consent-expires", { when: date(app.expires) || app.expires })}</span>
                        </span>
                      </>}
                      trailing={<Icon name="chevron-right" />}
                      selected={lastOpened() === app.id} tabIndex={-1}
                      actions={{ primary: () => { setLastOpened(app.id); setOpenId(app.id); } }} />
                  );
                }}
              </VirtualList>
            </div>
          </Show>
        </>
      }>{app => (
        <>
          <Show when={!hosted}><BackButton label={t("consent-back")} onClick={back} /></Show>
          <HxPresentationCard card={{ ...appCard(app()), bio: description(app()) }} heading kindLabel={t("consent-app-detail")} />
          <Scopes read={app().read} write={app().write} expires={app().expires} />
          {/* shown once the app relays or the person has chosen; a choice outlives a pause in relaying. */}
          <Show when={app().relay?.provides || (app().relay && app().relayUse) ? app().relay : undefined}>{relay => (
            <ToggleRow label={t("apps-relay-use")} help={t("apps-relay-use-help", { app: app().app })} checked={app().relayUse !== "off"} disabled={!props.onRelayUse}
              description={relay().provides ? undefined : t("apps-relay-not-providing", { app: app().app })}
              onChange={use => props.onRelayUse?.(app().id, use ? "use" : "off")} />
          )}</Show>
          <Show when={props.onActivity}>
            <ToggleRow label={t("consent-app-activity")} checked={app().activity === true}
              disabled={app().activity === undefined}
              onChange={enabled => props.onActivity?.(app().id, enabled)} />
          </Show>
          <div class="hx-flow__actions">
            <button type="button" class="hx-button hx-button--danger" aria-label={t("consent-revoke-app", { app: app().app })}
              onClick={() => { props.onRevoke(app().id); setOpenId(undefined); }}>{t("consent-revoke")}</button>
          </div>
        </>
      )}</Show>
    </section>
  );
}
