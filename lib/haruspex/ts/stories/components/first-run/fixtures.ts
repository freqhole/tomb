import type { FirstRunModel } from "@freqhole/haruspex/solid/ui";
import { storyPeople } from "@freqhole/haruspex/testing";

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
