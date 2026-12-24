import type { FirstRunModel } from "@freqhole/haruspex/solid/ui";
import { people } from "../../_data/cast";

const preview = { person: people.nancy, fingerprint: "4cd2:ff81:60b2:09ad" };

export const firstRunFixtures = {
  welcome: { step: "welcome" },
  choice: { step: "choice" },
  checking: { step: "checking" },
  creating: { step: "creating" },
  presence: { step: "presence", audience: "friends" },
  name: { step: "name", name: people.nancy.name, preview: { person: people.nancy } },
  fresh: { step: "fresh", preview },
  backup: { step: "backup" },
  restoring: { step: "restoring" },
  error: { step: "error", message: "setup could not be completed." },
  done: { step: "done", preview },
} satisfies Record<FirstRunModel["step"], FirstRunModel>;
