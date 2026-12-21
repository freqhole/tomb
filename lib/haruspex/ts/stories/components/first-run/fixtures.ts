import type { FirstRunModel, FirstRunTranslate } from "@freqhole/haruspex/solid/ui";
import { storyPeople } from "@freqhole/haruspex/testing";

const copy = {
  "welcome.title": "welcome",
  "welcome.detail": "set up an identity so people can recognize you.",
  "choice.title": "set up your identity",
  "choice.detail": "create a new identity or restore one from a backup.",
  "presence.title": "who can see you online",
  "presence.detail": "friends can see when you are online by default. you can change this later.",
  "name.title": "name your identity",
  "name.detail": "pick a display name people will recognize.",
  "fresh.title": "your identity is ready",
  "fresh.detail": "check the name and fingerprint before you continue.",
  "backup.title": "keep a backup",
  "backup.detail": "save a backup somewhere safe so you can recover your identity if you lose access to this device.",
  "restoring.title": "restoring your identity",
  "restoring.detail": "please wait while your backup is checked.",
  "error.title": "could not restore your identity",
  "error.detail": "you can try again or return to setup.",
  "done.title": "setup complete",
  "done.detail": "you can now use this identity.",
  "action.start": "get started",
  "action.create": "create an identity",
  "action.restore": "restore from a backup",
  "action.back": "go back",
  "action.confirm-name": "confirm name",
  "action.confirm-presence": "continue",
  "label.presence": "who can see me online",
  "audience.friends": "friends",
  "audience.everyone": "everyone",
  "audience.nobody": "nobody",
  "action.continue-to-backup": "continue to backup",
  "action.acknowledge-backup": "i understand",
  "action.retry": "try again",
  "action.finish": "finish setup",
  "label.name": "display name",
  "label.fingerprint": "fingerprint",
} satisfies Record<Parameters<FirstRunTranslate>[0], string>;

export const translateFirstRun: FirstRunTranslate = key => copy[key];

const preview = { person: storyPeople.nancy, fingerprint: "4cd2:ff81:60b2:09ad" };

export const firstRunFixtures = {
  welcome: { step: "welcome" },
  choice: { step: "choice" },
  presence: { step: "presence", audience: "friends" },
  name: { step: "name", name: storyPeople.nancy.name, preview: { person: storyPeople.nancy } },
  fresh: { step: "fresh", preview },
  backup: { step: "backup" },
  restoring: { step: "restoring" },
  error: { step: "error", message: "this backup could not be read." },
  done: { step: "done", preview },
} satisfies Record<FirstRunModel["step"], FirstRunModel>;
