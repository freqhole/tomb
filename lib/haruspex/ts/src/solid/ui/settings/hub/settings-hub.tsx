import { createEffect, createSignal, createUniqueId, For, Show, useContext } from "solid-js";
import { useT } from "../../i18n/context.jsx";
import { SearchField } from "../../patterns/search-field/index.jsx";
import { BackButton, PrimitiveEmptyState } from "../../primitives/index.js";
import type { SecurityDevicesSectionProps } from "../../devices/security-devices.jsx";
import { SecurityDevicesSection } from "../../devices/security-devices.jsx";
import type { DangerZoneProps } from "../danger-zone.jsx";
import { DangerZone } from "../danger-zone.jsx";
import { ToggleRow } from "../toggle-row.jsx";
import { BackupSettings } from "../backup-settings.jsx";
import type { PeerBackup } from "../../../../peer/backup.js";
import { WorkspaceDetail, WorkspaceLayout } from "../../social-panel/workspace-layout.jsx";

export type SettingsHubScreen = "reachability" | "presence" | "requests" | "connections" | "security" | "backup" | "erase";
export type SettingsReachability = "everyone" | "friends" | "nobody";
export type SettingsRequests = "allowed" | "not_allowed";

/** a host-owned row that opens the host's own screen. */
export interface SettingsHubLinkRow {
  id: string;
  label: string;
  value?: string;
  onOpen: () => void;
}

interface SettingsHubData {
  /** rows above the settings groups, such as the profile. */
  leadRows?: readonly SettingsHubLinkRow[];
  /** rows that join the account group, such as devices and apps. */
  accountRows?: readonly SettingsHubLinkRow[];
  reachability: {
    value: SettingsReachability;
    onChange: (value: SettingsReachability) => void;
    lockedReason?: string;
  };
  presence: {
    value: "everyone" | "friends" | "nobody";
    onChange: (value: "everyone" | "friends" | "nobody") => void;
    lockedReason?: string;
  };
  requests?: {
    value: SettingsRequests;
    onChange: (value: SettingsRequests) => void;
    lockedReason?: string;
  };
  connections?: {
    relays: readonly { id: string; label: string; mayDeliverRequests: boolean }[];
    onRelayChange: (id: string, mayDeliverRequests: boolean) => void;
    lockedReason?: string;
  };
  onLinkDevice?: () => void;
  security?: SecurityDevicesSectionProps;
  backup?: PeerBackup;
  danger?: DangerZoneProps;
}

export type SettingsHubProps = SettingsHubData & (
  | {
      mode?: "settings";
      screen: SettingsHubScreen | null;
      onScreenChange: (screen: SettingsHubScreen | null) => void;
    }
  | {
      mode: "first-run";
      firstRunQuestion: "presence" | "requests";
      onContinue: () => void;
      onBack: () => void;
    }
);

interface ChoiceOption<T extends string> {
  value: T;
  label: string;
  detail: string;
}

function ChoiceList<T extends string>(props: {
  title: string;
  summary: string;
  value: T;
  options: readonly ChoiceOption<T>[];
  onChange: (value: T) => void;
  lockedReason?: string;
}) {
  const t = useT();
  const id = createUniqueId();
  return (
    <div class="hx-settings-hub__choice">
      <p class="hx-settings-hub__summary">{props.summary}</p>
      <fieldset class="hx-settings-hub__options" disabled={props.lockedReason !== undefined}>
        <legend>{props.title}</legend>
        <For each={props.options}>{option => (
          <label class="hx-settings-hub__option">
            <input
              type="radio"
              name={`${id}-choice`}
              value={option.value}
              checked={props.value === option.value}
              onChange={() => props.onChange(option.value)}
            />
            <span class="hx-settings-hub__option-copy">
              <span class="hx-settings-hub__option-label">{option.label}</span>
              <span class="hx-settings-hub__option-detail">{option.detail}</span>
            </span>
          </label>
        )}</For>
      </fieldset>
      <Show when={props.lockedReason}>
        {reason => <p role="note" class="hx-settings-hub__reason">{t("settings-hub-locked-reason", { reason: reason() })}</p>}
      </Show>
    </div>
  );
}

interface HubRow {
  id: string;
  label: string;
  value?: string;
  scope?: string;
  lockedReason?: string;
  disabledReason?: string;
  onOpen?: () => void;
}

export function SettingsHub(props: SettingsHubProps) {
  const t = useT();
  const layout = useContext(WorkspaceLayout);
  const id = createUniqueId();
  let root: HTMLDivElement | undefined;
  const firstRun = () => props.mode === "first-run";
  const screen = () => props.mode === "first-run" ? null : props.screen;
  const reachabilityOptions = (): readonly ChoiceOption<SettingsReachability>[] => [
    { value: "everyone", label: t("settings-hub-everyone"), detail: t("settings-hub-reach-everyone-detail") },
    { value: "friends", label: t("settings-hub-friends"), detail: t("settings-hub-reach-friends-detail") },
    { value: "nobody", label: t("settings-hub-nobody"), detail: t("settings-hub-reach-nobody-detail") },
  ];
  const presenceOptions = (): readonly ChoiceOption<"everyone" | "friends" | "nobody">[] => [
    { value: "everyone", label: t("settings-hub-everyone"), detail: t("settings-hub-presence-everyone-detail") },
    { value: "friends", label: t("settings-hub-friends"), detail: t("settings-hub-presence-friends-detail") },
    { value: "nobody", label: t("settings-hub-nobody"), detail: t("settings-hub-presence-nobody-detail") },
  ];
  const requestOptions = (): readonly ChoiceOption<SettingsRequests>[] => [
    { value: "allowed", label: t("settings-hub-allowed"), detail: t("settings-hub-requests-allowed-detail") },
    { value: "not_allowed", label: t("settings-hub-not-allowed"), detail: t("settings-hub-requests-not-allowed-detail") },
  ];
  const screenTitle = () => {
    const active = screen();
    if (active === "reachability") return t("settings-hub-reachability");
    if (active === "presence") return t("settings-hub-presence");
    if (active === "requests") return t("settings-hub-requests");
    if (active === "connections") return t("settings-hub-connections");
    if (active === "security") return t("settings-hub-security");
    if (active === "backup") return t("settings-hub-backup");
    if (active === "erase") return t("settings-hub-erase");
    return t("settings-title");
  };
  const rows = (): HubRow[] => [
    {
      id: "reachability",
      label: t("settings-hub-reachability"),
      value: t(`settings-hub-${props.reachability.value}`),
      scope: t("settings-hub-this-device"),
      lockedReason: props.reachability.lockedReason,
    },
    {
      id: "presence",
      label: t("settings-hub-presence"),
      value: t(`settings-hub-${props.presence.value}`),
      scope: t("settings-hub-all-devices"),
      lockedReason: props.presence.lockedReason,
    },
    {
      id: "requests",
      label: t("settings-hub-requests"),
      value: props.requests ? t(`settings-hub-${props.requests.value === "not_allowed" ? "not-allowed" : "allowed"}`) : t("settings-hub-not-set"),
      scope: t("settings-hub-all-devices"),
      lockedReason: props.requests?.lockedReason,
      disabledReason: props.reachability.value === "nobody" ? t("settings-hub-requests-disabled") : undefined,
    },
    {
      id: "connections",
      label: t("settings-hub-connections"),
      value: props.connections ? t("settings-hub-relay-count", { count: props.connections.relays.length }) : t("settings-hub-preview"),
      scope: t("settings-hub-this-device"),
      lockedReason: props.connections?.lockedReason,
    },
    {
      id: "security",
      label: t("settings-hub-security"),
      value: props.security ? t("settings-hub-device-count", { count: props.security.devices.length }) : t("settings-hub-not-set"),
      scope: t("settings-hub-all-devices"),
    },
    {
      id: "backup",
      label: t("settings-hub-backup"),
      value: props.backup ? undefined : t("settings-hub-preview"),
      scope: t("settings-hub-all-devices"),
    },
    {
      id: "erase",
      label: t("settings-hub-erase"),
      value: t("settings-hub-preview"),
      scope: t("settings-hub-this-device"),
    },
  ];

  const back = () => {
    if (props.mode === "first-run") {
      props.onBack();
      return;
    }
    const previous = props.screen;
    props.onScreenChange(null);
    queueMicrotask(() => root?.querySelector<HTMLButtonElement>(`[data-settings-row="${previous}"]`)?.focus());
  };
  const [query, setQuery] = createSignal("");
  const matches = (row: HubRow) => {
    const needle = query().trim().toLocaleLowerCase();
    return !needle || [row.label, row.value].some(text => text?.toLocaleLowerCase().includes(needle));
  };
  // the home groups, narrowed by the search; a group with no matching rows is left out.
  const groups = () => {
    const all = rows();
    return ([
      { id: "lead", class: "hx-settings-hub__lead-group", rows: [...props.leadRows ?? []] },
      { id: "privacy", title: t("settings-section-privacy"), rows: all.slice(0, 3) },
      { id: "device", title: t("settings-hub-device-group"), rows: all.slice(3, 4) },
      { id: "account", title: t("settings-hub-account"), rows: [...all.slice(4, 6), ...props.accountRows ?? []] },
      { id: "danger", class: "hx-settings-hub__danger-group", rows: all.slice(6, 7) },
    ] satisfies { id: string; class?: string; title?: string; rows: HubRow[] }[])
      .map(group => ({ ...group, rows: group.rows.filter(matches) }))
      .filter(group => group.rows.length > 0);
  };
  const moveRowFocus = (event: KeyboardEvent & { currentTarget: HTMLButtonElement }) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const buttons = Array.from(event.currentTarget.closest(".hx-settings-hub__rows")!.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
    const current = buttons.indexOf(event.currentTarget);
    buttons[(current + (event.key === "ArrowDown" ? 1 : buttons.length - 1)) % buttons.length]?.focus();
  };
  const valueSummary = (key:
    | `reach-${SettingsReachability}`
    | `presence-${"everyone" | "friends" | "nobody"}`
    | `requests-${"allowed" | "not-allowed"}`) => t(`settings-hub-summary-${key}`);

  createEffect(() => {
    const activeScreen = screen();
    const firstRunQuestion = props.mode === "first-run" ? props.firstRunQuestion : undefined;
    if ((activeScreen && !layout?.wide()) || firstRunQuestion) {
      queueMicrotask(() => {
        (root?.querySelector<HTMLInputElement>('input[type="radio"]:checked') ?? root?.querySelector<HTMLButtonElement>(".hx-settings-hub__back"))?.focus();
      });
    }
  });

  return (
    <div
      ref={element => (root = element)}
      class="hx-settings-hub"
      onKeyDown={event => {
        if (event.key === "Escape" && (screen() || (props.mode === "first-run" && props.firstRunQuestion === "requests"))) {
          event.preventDefault();
          back();
        }
      }}
    >
      <Show when={screen()}><WorkspaceDetail>
        <section class="hx-settings-hub__screen">
          <div class="hx-settings-hub__screen-heading">
            <BackButton class="hx-settings-hub__back" label={t("settings-hub-back")} onClick={back} />
            <Show when={screen() !== "security" || !props.security}>
              <h2>{screenTitle()}</h2>
            </Show>
          </div>
          <Show when={screen() === "reachability"}>
            <ChoiceList
              title={t("settings-hub-reachability")}
              summary={valueSummary(`reach-${props.reachability.value}`)}
              value={props.reachability.value}
              options={reachabilityOptions()}
              onChange={props.reachability.onChange}
              lockedReason={props.reachability.lockedReason}
            />
          </Show>
          <Show when={screen() === "presence"}>
            <ChoiceList
              title={t("settings-hub-presence")}
              summary={valueSummary(`presence-${props.presence.value}`)}
              value={props.presence.value}
              options={presenceOptions()}
              onChange={props.presence.onChange}
              lockedReason={props.presence.lockedReason}
            />
          </Show>
          <Show when={screen() === "requests"}>
            <Show when={props.requests} fallback={<p class="hx-settings-hub__summary">{t("settings-hub-not-configured")}</p>}>
              {requests => (
                <ChoiceList
                  title={t("settings-hub-requests")}
                  summary={valueSummary(`requests-${requests().value === "not_allowed" ? "not-allowed" : "allowed"}`)}
                  value={requests().value}
                  options={requestOptions()}
                  onChange={requests().onChange}
                  lockedReason={requests().lockedReason}
                />
              )}
            </Show>
          </Show>
          <Show when={screen() === "connections"}>
            <p class="hx-settings-hub__summary">{t("settings-hub-connections-detail")}</p>
            <Show when={props.connections?.lockedReason}>
              {reason => <p role="note" class="hx-settings-hub__reason">{t("settings-hub-locked-reason", { reason: reason() })}</p>}
            </Show>
            <Show when={props.connections} fallback={<p>{t("settings-hub-not-configured")}</p>}>
              {connections => (
                <ul class="hx-settings-hub__relay-list">
                  <For each={connections().relays}>{relay => (
                    <li>
                      <ToggleRow
                        label={relay.label}
                        description={t("settings-hub-relay-delivery")}
                        checked={relay.mayDeliverRequests}
                        disabled={connections().lockedReason !== undefined}
                        onChange={checked => connections().onRelayChange(relay.id, checked)}
                      />
                    </li>
                  )}</For>
                </ul>
              )}
            </Show>
          </Show>
          <Show when={screen() === "security"}>
            <Show when={props.security} fallback={
              <div class="hx-settings-hub__unavailable">
                <p class="hx-settings-hub__summary">{t("settings-hub-not-configured")}</p>
                <Show when={props.onLinkDevice}>
                  {onLinkDevice => <button type="button" class="hx-button hx-button--secondary" onClick={onLinkDevice()}>{t("devices-link-device")}</button>}
                </Show>
              </div>
            }>
              {security => <SecurityDevicesSection {...security()} />}
            </Show>
          </Show>
          <Show when={screen() === "backup"}>
            <Show when={props.backup} fallback={<p class="hx-settings-hub__summary">{t("settings-hub-backup-detail")}</p>}>
              {backup => <BackupSettings backup={backup()} hubName={id => props.connections?.relays.find(relay => relay.id === id)?.label} />}
            </Show>
          </Show>
          <Show when={screen() === "erase"}>
            <p class="hx-settings-hub__summary">{t("settings-hub-erase-detail")}</p>
            <Show when={props.danger} fallback={<p>{t("settings-hub-not-configured")}</p>}>
              {danger => <DangerZone {...danger()} />}
            </Show>
          </Show>
        </section>
      </WorkspaceDetail></Show>
      <Show when={!screen() || layout?.wide()}>
        <Show when={firstRun()} fallback={
          <section class="hx-settings-hub__home" aria-labelledby={`${id}-title`}>
            <SearchField value={query()} onValueChange={setQuery} label={t("settings-hub-search")} />
            <h2 id={`${id}-title`}>{t("settings-title")}</h2>
            <Show when={props.reachability.value === "nobody"}>
              <p role="note" class="hx-settings-hub__quiet-banner">{t("settings-hub-nobody-banner")}</p>
            </Show>
            <nav aria-label={t("settings-hub-navigation")}>
              <div class="hx-settings-hub__rows">
                <For each={groups()} fallback={<PrimitiveEmptyState level={3} heading={t("settings-hub-no-match")} />}>{group =>
                  <section class={group.class} aria-labelledby={group.title ? `${id}-group-${group.id}` : undefined}>
                    <Show when={group.title}><h3 id={`${id}-group-${group.id}`}>{group.title}</h3></Show>
                    <ul><For each={group.rows}>{row => <li>{renderRow(row)}</li>}</For></ul>
                  </section>
                }</For>
              </div>
            </nav>
          </section>
        }>
          <section class="hx-settings-hub__screen hx-settings-hub__first-run" aria-labelledby="settings-hub-first-run-title">
            <Show when={props.mode === "first-run" && props.firstRunQuestion === "presence"}>
              <h2 id="settings-hub-first-run-title">{t("settings-hub-presence")}</h2>
              <ChoiceList
                title={t("settings-hub-presence")}
                summary={valueSummary(`presence-${props.presence.value}`)}
                value={props.presence.value}
                options={presenceOptions()}
                onChange={props.presence.onChange}
              />
            </Show>
            <Show when={props.mode === "first-run" && props.firstRunQuestion === "requests"}>
              <div class="hx-settings-hub__screen-heading">
                <BackButton class="hx-settings-hub__back" label={t("first-run-action-back")} onClick={props.mode === "first-run" ? props.onBack : undefined} />
                <h2 id="settings-hub-first-run-title">{t("settings-hub-requests")}</h2>
              </div>
              <Show when={props.requests} fallback={<p>{t("settings-hub-not-configured")}</p>}>
                {requests => (
                  <ChoiceList
                    title={t("settings-hub-requests")}
                    summary={valueSummary(`requests-${requests().value === "not_allowed" ? "not-allowed" : "allowed"}`)}
                    value={requests().value}
                    options={requestOptions()}
                    onChange={requests().onChange}
                  />
                )}
              </Show>
            </Show>
            <div class="hx-settings-hub__first-run-actions">
              <span>{props.mode === "first-run" && props.firstRunQuestion === "presence" ? t("settings-hub-step-one") : t("settings-hub-step-two")}</span>
              <button type="button" class="hx-button hx-button--primary" onClick={props.mode === "first-run" ? props.onContinue : undefined}>
                {t("settings-hub-continue")}
              </button>
            </div>
          </section>
        </Show>
      </Show>
    </div>
  );

  function renderRow(row: HubRow) {
    return (
      <button
        type="button"
        class={`hx-settings-hub__row${row.id === "erase" ? " hx-settings-hub__row--danger" : ""}`}
        data-settings-row={row.id}
        aria-current={layout?.wide() && screen() === row.id ? "true" : undefined}
        data-tour={`settings-${row.id}`}
        disabled={row.disabledReason !== undefined}
        onClick={() => {
          if (row.onOpen) row.onOpen();
          else if (props.mode !== "first-run") props.onScreenChange(row.id as SettingsHubScreen);
        }}
        onKeyDown={moveRowFocus}
      >
        <span class="hx-settings-hub__row-copy">
          <span class="hx-settings-hub__row-label">{row.label}</span>
          <Show when={row.value}><span class="hx-settings-hub__row-value">{row.value}</span></Show>
          <Show when={row.scope}><span class="hx-settings-hub__scope">{row.scope}</span></Show>
          <Show when={row.disabledReason || row.lockedReason}>
            <span class="hx-settings-hub__reason">
              {row.lockedReason ? t("settings-hub-locked-reason", { reason: row.lockedReason }) : row.disabledReason}
            </span>
          </Show>
        </span>
        <Show when={row.lockedReason}><span class="hx-settings-hub__lock">{t("settings-hub-locked")}</span></Show>
        <span class="hx-settings-hub__chevron" aria-hidden="true" />
      </button>
    );
  }
}
