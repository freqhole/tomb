import { expect, it } from "vitest";
import { accentToneFor } from "../../../state/accent-color.js";
import { RecordIdSchema } from "../../../social/core/primitives.js";
import { cast } from "../../../testing/peer/cast.js";
import type { GroupPort } from "../../groups.js";
import { projectGroups } from "./view.js";

it("projects the invitation record's arrival time", () => {
  const owner = cast.sluggo.key;
  const state = {
    owned: [],
    memberOf: [],
    invites: [{
      row: {
        recordKind: "peer_group_membership",
        id: RecordIdSchema.parse(JSON.stringify([owner, "invite"])),
        revision: 0,
        updatedAt: 1234,
        deletedAt: null,
        version: 1,
        value: {},
      },
      body: {
        groupId: "garden",
        inviteId: "invite",
        owner,
        card: { name: "garden" },
        status: "pending",
      },
    }],
  } satisfies Awaited<ReturnType<GroupPort["read"]>>;
  const snapshot = projectGroups(state, cast.nancy.key, (key) => ({
    id: key,
    name: "person",
    initials: "P",
    tone: accentToneFor(key),
    description: "",
  }));
  expect(snapshot.invites).toMatchObject([{ id: "invite", receivedAt: 1234 }]);
});
