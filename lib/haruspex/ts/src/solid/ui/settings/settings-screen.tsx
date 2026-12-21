import { createUniqueId, For, Show, type JSX } from "solid-js";
import { joinClasses } from "../join-classes.js";
import { BackupRow, type BackupRowTranslate, type BackupStatus } from "./backup-row.jsx";
import { ConnectionRow, type ConnectionRowTranslate, type ConnectionStatus } from "./connection-row.jsx";
import { DangerZone, type DangerZoneTranslate } from "./danger-zone.jsx";
import { SegmentedChoice } from "./segmented-choice.jsx";
import { ToggleRow } from "./toggle-row.jsx";

export type ProfileVisibility = "friends" | "everyone" | "nobody";
export type IncomingRequestsPolicy = "everyone" | "nobody";

export type SettingsScreenKey =
  | "title"
  | "section.connection" | "section.privacy" | "section.preferences" | "section.backup"
  | `connection.${Parameters<ConnectionRowTranslate>[0]}`
  | "visibility.label" | `visibility.${ProfileVisibility}`
  | "requests.label" | `requests.${IncomingRequestsPolicy}`
  | `backup.${Parameters<BackupRowTranslate>[0]}`
  | `danger.${Parameters<DangerZoneTranslate>[0]}`;

export type SettingsScreenTranslate = (key: SettingsScreenKey) => string;

export interface SettingsToggleView {
  id: string;
  label: string;
  description?: string;
  checked: boolean;
}

export interface SettingsScreenClasses {
  root?: string;
  heading?: string;
  section?: string;
  sectionHeading?: string;
}

export interface SettingsScreenProps {
  connection: { status: ConnectionStatus; address?: string }; // needs: peer.connectionControl
  profileVisibility: ProfileVisibility; // needs: peer.settings
  incomingRequests: IncomingRequestsPolicy; // needs: peer.settings
  toggles: readonly SettingsToggleView[]; // needs: peer.settings
  backup: { status?: BackupStatus; lastExportLabel?: string }; // needs: peer.backupExport
  danger: { // needs: peer.destroyIdentity
    confirmOpen: boolean;
    typed: string;
    confirmationWord: string;
    consequences: readonly string[];
    destroying?: boolean;
  };
  translate: SettingsScreenTranslate;
  // set when a surrounding tab already says "settings"
  hideHeading?: boolean;
  onStart: () => void; // needs: peer.connectionControl
  onStop: () => void; // needs: peer.connectionControl
  onProfileVisibilityChange: (value: ProfileVisibility) => void; // needs: peer.settings
  onIncomingRequestsChange: (value: IncomingRequestsPolicy) => void; // needs: peer.settings
  onToggle: (id: string, checked: boolean) => void; // needs: peer.settings
  onExport: () => void; // needs: peer.backupExport
  onRequestDestroy: () => void; // needs: peer.destroyIdentity
  onTypedChange: (value: string) => void; // needs: peer.destroyIdentity
  onConfirmDestroy: () => void; // needs: peer.destroyIdentity
  onCancelDestroy: () => void; // needs: peer.destroyIdentity
  class?: string;
  classes?: SettingsScreenClasses;
}

export function SettingsScreen(props: SettingsScreenProps) {
  const id = createUniqueId();
  const t = (key: SettingsScreenKey) => props.translate(key);
  const connectionT: ConnectionRowTranslate = key => t(`connection.${key}` as const);
  const backupT: BackupRowTranslate = key => t(`backup.${key}` as const);
  const dangerT: DangerZoneTranslate = key => t(`danger.${key}` as const);

  const Section = (section: { name: "connection" | "privacy" | "preferences" | "backup"; children: JSX.Element }) => (
    <section
      class={joinClasses("hx-settings__section", props.classes?.section)}
      data-section={section.name}
      aria-labelledby={`${id}-${section.name}`}
    >
      <h3 id={`${id}-${section.name}`} class={joinClasses("hx-settings__section-heading", props.classes?.sectionHeading)}>
        {t(`section.${section.name}` as const)}
      </h3>
      {section.children}
    </section>
  );

  return (
    <div class={joinClasses("hx-settings", props.classes?.root, props.class)}>
      <Show when={!props.hideHeading}>
        <h2 class={joinClasses("hx-settings__heading", props.classes?.heading)}>{t("title")}</h2>
      </Show>
      <Section name="connection">
        <ConnectionRow
          status={props.connection.status}
          address={props.connection.address}
          translate={connectionT}
          onStart={props.onStart}
          onStop={props.onStop}
        />
      </Section>
      <Section name="privacy">
        <SegmentedChoice
          label={t("visibility.label")}
          options={(["friends", "everyone", "nobody"] as const).map(value => ({ value, label: t(`visibility.${value}` as const) }))}
          value={props.profileVisibility}
          onChange={props.onProfileVisibilityChange}
        />
        <SegmentedChoice
          label={t("requests.label")}
          options={(["everyone", "nobody"] as const).map(value => ({ value, label: t(`requests.${value}` as const) }))}
          value={props.incomingRequests}
          onChange={props.onIncomingRequestsChange}
        />
      </Section>
      <Section name="preferences">
        <ul class="hx-settings__toggles">
          <For each={props.toggles}>
            {toggle => (
              <li>
                <ToggleRow
                  label={toggle.label}
                  description={toggle.description}
                  checked={toggle.checked}
                  onChange={checked => props.onToggle(toggle.id, checked)}
                />
              </li>
            )}
          </For>
        </ul>
      </Section>
      <Section name="backup">
        <BackupRow
          status={props.backup.status}
          lastExportLabel={props.backup.lastExportLabel}
          translate={backupT}
          onExport={props.onExport}
        />
      </Section>
      <DangerZone
        class={joinClasses("hx-settings__section", props.classes?.section)}
        confirmOpen={props.danger.confirmOpen}
        typed={props.danger.typed}
        confirmationWord={props.danger.confirmationWord}
        consequences={props.danger.consequences}
        destroying={props.danger.destroying}
        translate={dangerT}
        onRequestDestroy={props.onRequestDestroy}
        onTypedChange={props.onTypedChange}
        onConfirmDestroy={props.onConfirmDestroy}
        onCancel={props.onCancelDestroy}
      />
    </div>
  );
}
