import type { FirstRunModel } from "@freqhole/haruspex/solid/ui";
import { people } from "../../_data/cast";

const preview = { person: people.nancy };

export const firstRunFixtures = {
  welcome: { step: "welcome" },
  choice: { step: "choice" },
  checking: { step: "checking" },
  creating: { step: "creating" },
  presence: { step: "presence", audience: "friends" },
  name: { step: "name", name: people.nancy.name, bio: people.nancy.bio ?? "" },
  fresh: { step: "fresh", preview },
  backup: { step: "backup" },
  restoring: { step: "restoring" },
  error: { step: "error", message: "an identity already exists on this device." },
  done: { step: "done", preview },
} satisfies Record<FirstRunModel["step"], FirstRunModel>;
