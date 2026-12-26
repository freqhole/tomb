import type { RelaySettingsView, SettingsToggleView } from "@freqhole/haruspex/solid/ui";
import { defaultUiTranslator, type UiTranslator } from "@freqhole/haruspex/i18n";
import { people, shortCastKey } from "../../_data/cast";

export const visibilityOptions = [
  { value: "friends", label: "friends" },
  { value: "everyone", label: "everyone" },
  { value: "nobody", label: "nobody" },
] as const;

export const requestOptions = [
  { value: "everyone", label: "everyone" },
  { value: "nobody", label: "nobody" },
] as const;

export const confirmationWord = "destroy";

export const consequences = [
  "your identity keys are deleted from this device",
  "friends will no longer recognize this device",
  "this cannot be undone without a backup",
] as const;

export const settingsToggles = (t: UiTranslator = defaultUiTranslator): readonly SettingsToggleView[] => [
  { id: "sounds", label: t("settings-toggle-sounds"), description: t("settings-toggle-sounds-detail"), checked: true },
  { id: "nearby", label: t("settings-toggle-nearby"), checked: false },
  { id: "previews", label: t("settings-toggle-previews"), description: t("settings-toggle-previews-detail"), checked: true },
];

export const relayView: RelaySettingsView = {
  holdsForFriends: true,
  caps: { items: 1000, perPeer: 50, bytes: 16384, days: 60 },
  relays: [
    { id: people.sluggo.id, label: people.sluggo.name, status: "online" },
    { id: people.phil.id, label: people.phil.name, status: "offline" },
    { id: people.oona.id, label: shortCastKey("oona"), status: "unknown" },
  ],
};
