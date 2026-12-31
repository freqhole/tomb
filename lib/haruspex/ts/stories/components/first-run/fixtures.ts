import type { FirstRunModel } from "@freqhole/haruspex/solid/ui";
import { castKey } from "@freqhole/haruspex/testing";
import { people } from "../../_data/cast";

const preview = { person: people.nancy };
const saved = {
  scope: "full", identity: castKey("nancy"), createdAt: Date.UTC(2026, 11, 30, 18), name: people.nancy.name, used: false,
  friends: 12, apps: 3, groups: 2, threads: 9, messages: 214,
} as const;

export const firstRunFixtures = {
  welcome: { step: "welcome" },
  choice: { step: "choice" },
  checking: { step: "checking" },
  creating: { step: "creating" },
  presence: { step: "presence", audience: "friends" },
  name: { step: "name", name: people.nancy.name, bio: people.nancy.bio ?? "" },
  fresh: { step: "fresh", preview },
  backup: { step: "backup" },
  restore: { step: "restore", status: { status: "restore" } },
  review: { step: "review", backup: saved },
  restoring: { step: "restoring" },
  error: { step: "error", message: "an identity already exists on this device." },
  done: { step: "done", preview },
} satisfies Record<FirstRunModel["step"], FirstRunModel>;

/** the review of a small backup whose code already set up a device. */
export const usedSmallBackup = { step: "review", backup: { ...saved, scope: "small", used: true, groups: 0, threads: 0, messages: 0 } } satisfies FirstRunModel;
