import { createUniqueId, For, Show, type JSX } from "solid-js";
import { joinClasses } from "../join-classes.js";
import { useT } from "../i18n/context.jsx";
import { BackupRow, type BackupStatus } from "./backup-row.jsx";
import { ConnectionRow, type ConnectionStatus } from "./connection-row.jsx";
import { DangerZone } from "./danger-zone.jsx";
import { SegmentedChoice } from "./segmented-choice.jsx";
import { ToggleRow } from "./toggle-row.jsx";
import { ReachabilityChoice, type ReachabilityChoiceProps } from "./reachability-choice.jsx";
import { PresenceAudienceChoice, type PresenceAudienceChoiceProps } from "./presence-audience-choice.jsx";
import { RelaySettings, type RelaySettingsProps } from "./relay-settings.jsx";

export type ProfileVisibility = "friends" | "everyone" | "nobody";
export type IncomingRequestsPolicy = "everyone" | "nobody";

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
  reachability?: ReachabilityChoiceProps;
  presenceAudience?: PresenceAudienceChoiceProps;
  relays?: RelaySettingsProps;
  toggles: readonly SettingsToggleView[]; // needs: peer.settings
  backup: { status?: BackupStatus; lastExportLabel?: string }; // needs: peer.backupExport
  danger: { // needs: peer.destroyIdentity
    confirmOpen: boolean;
    typed: string;
    confirmationWord: string;
    consequences: readonly string[];
    destroying?: boolean;
  };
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
  const t = useT();

  const Section = (section: { name: "connection" | "privacy" | "relays" | "preferences" | "backup"; children: JSX.Element }) => (
    <section
      class={joinClasses("hx-settings__section", props.classes?.section)}
      data-section={section.name}
      aria-labelledby={`${id}-${section.name}`}
    >
      <h3 id={`${id}-${section.name}`} class={joinClasses("hx-settings__section-heading", props.classes?.sectionHeading)}>
        {t(`settings-section-${section.name}`)}
      </h3>
      {section.children}
    </section>
  );

  return (
    <div class={joinClasses("hx-settings", props.classes?.root, props.class)}>
      <Show when={!props.hideHeading}>
        <h2 class={joinClasses("hx-settings__heading", props.classes?.heading)}>{t("settings-title")}</h2>
      </Show>
      <Section name="connection">
        <ConnectionRow
          status={props.connection.status}
          address={props.connection.address}
          onStart={props.onStart}
          onStop={props.onStop}
        />
      </Section>
      <Section name="privacy">
        <SegmentedChoice
          label={t("settings-visibility-label")}
          options={(["friends", "everyone", "nobody"] as const).map(value => ({ value, label: t(`settings-audience-${value}`) }))}
          value={props.profileVisibility}
          onChange={props.onProfileVisibilityChange}
        />
        <SegmentedChoice
          label={t("settings-requests-label")}
          options={(["everyone", "nobody"] as const).map(value => ({ value, label: t(`settings-audience-${value}`) }))}
          value={props.incomingRequests}
          onChange={props.onIncomingRequestsChange}
        />
        <Show when={props.reachability}>{view => <ReachabilityChoice {...view()} />}</Show>
        <Show when={props.presenceAudience}>{view => <PresenceAudienceChoice {...view()} />}</Show>
      </Section>
      <Show when={props.relays}>{view => (
        <Section name="relays"><RelaySettings {...view()} /></Section>
      )}</Show>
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
        onRequestDestroy={props.onRequestDestroy}
        onTypedChange={props.onTypedChange}
        onConfirmDestroy={props.onConfirmDestroy}
        onCancel={props.onCancelDestroy}
      />
    </div>
  );
}
