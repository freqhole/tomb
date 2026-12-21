import type {
  BackupRowTranslate,
  ConnectionRowTranslate,
  DangerZoneTranslate,
  SettingsScreenTranslate,
  SettingsToggleView,
} from "@freqhole/haruspex/solid/ui";

function prefixed<P extends string, K extends string>(prefix: P, copy: Record<K, string>) {
  return Object.fromEntries(Object.entries(copy).map(([key, value]) => [`${prefix}.${key}`, value])) as Record<`${P}.${K}`, string>;
}

const connectionCopy = {
  endpoint: "peer endpoint",
  online: "online",
  offline: "offline",
  starting: "starting",
  stopping: "stopping",
  start: "start",
  stop: "stop",
} satisfies Record<Parameters<ConnectionRowTranslate>[0], string>;

const backupCopy = {
  title: "identity backup",
  detail: "export your keys and friends list to a file you keep somewhere safe.",
  export: "export backup",
  exporting: "exporting backup",
  exported: "backup exported",
  failed: "could not export the backup",
} satisfies Record<Parameters<BackupRowTranslate>[0], string>;

const dangerCopy = {
  title: "danger zone",
  detail: "destroying your identity removes it from this device for good.",
  action: "destroy identity…",
  "confirm-title": "destroy this identity?",
  "confirm-instruction": "to confirm, type",
  "confirm-action": "destroy identity and data",
  cancel: "keep my identity",
  destroying: "destroying identity",
} satisfies Record<Parameters<DangerZoneTranslate>[0], string>;

const screenCopy = {
  title: "settings",
  "section.connection": "connection",
  "section.privacy": "privacy",
  "section.preferences": "preferences",
  "section.backup": "backup",
  "visibility.label": "who can see your profile",
  "visibility.friends": "friends",
  "visibility.everyone": "everyone",
  "visibility.nobody": "nobody",
  "requests.label": "who can send you friend requests",
  "requests.everyone": "everyone",
  "requests.nobody": "nobody",
  ...prefixed("connection", connectionCopy),
  ...prefixed("backup", backupCopy),
  ...prefixed("danger", dangerCopy),
} satisfies Record<Parameters<SettingsScreenTranslate>[0], string>;

export const translateConnection: ConnectionRowTranslate = key => connectionCopy[key];
export const translateBackup: BackupRowTranslate = key => backupCopy[key];
export const translateDanger: DangerZoneTranslate = key => dangerCopy[key];
export const translateSettings: SettingsScreenTranslate = key => screenCopy[key];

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

export const toggles: readonly SettingsToggleView[] = [
  { id: "sounds", label: "message sounds", description: "play a short sound when a message arrives.", checked: true },
  { id: "nearby", label: "show me to nearby friends", checked: false },
  { id: "previews", label: "link previews", description: "fetch a preview for links friends send you.", checked: true },
];
