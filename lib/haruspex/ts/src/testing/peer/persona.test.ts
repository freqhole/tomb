import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

import { personaSchema, personasSchema } from "../../peer/bootstrap/world/persona.js";
import { personaCommandNames } from "../../peer/bootstrap/world/world.generated.js";

const world = JSON.parse(readFileSync(
  new URL("../../../../rust/fixtures/world/world.json", import.meta.url),
  "utf8",
)) as { personas: unknown };

it("loads fixtures for every persona behavior, command, scope and trigger", () => {
  const personas = personasSchema.parse(world.personas);
  const values = Object.values(personas);

  expect(new Set(values.map(({ friendRequest }) => friendRequest?.answer))).toEqual(
    new Set(["accept", "decline", "never", "delayed"]),
  );
  expect(new Set(values.map(({ chat }) => chat?.behavior))).toEqual(
    new Set(["reply", "noReply", "emoji", "cycle"]),
  );
  const enabled = new Set(values.flatMap(({ chat }) => chat?.commands?.enabled ?? []));
  expect(personaCommandNames.every((command) => enabled.has(command))).toBe(true);
  expect(values.every(({ chat }) => chat?.commands?.enabled.includes("/help"))).toBe(true);
  expect(values.map(({ chat }) => chat?.commands?.scope)).toEqual(expect.arrayContaining(["anyone", "owner"]));
  expect(values.some(({ chat }) => chat?.triggers?.some((trigger) => "reply" in trigger))).toBe(true);
  expect(values.some(({ chat }) => chat?.triggers?.some((trigger) => "reaction" in trigger))).toBe(true);
  expect(values.some(({ presence }) => presence?.behavior === "flap")).toBe(true);
  expect(values.some(({ appUse }) => appUse?.length)).toBe(true);
});

it.each([
  { chat: { behavior: "random" } },
  { chat: { behavior: "noReply", triggers: [{ phrase: "help", match: "substring", reply: "help text" }] } },
  { chat: { behavior: "reply", replies: ["hi"], commands: { scope: "anyone", enabled: ["/unknown"] } } },
  { friendRequest: { answer: "delayed", decision: "accept", after: "0s" } },
  { presence: { behavior: "flap", onlineFor: "1x", offlineFor: "10s" } },
  { appUse: [{ app: "necropolis", action: "paint", every: "999999999999999999d" }] },
])("rejects malformed or unknown persona behavior data: %j", (persona) => {
  expect(personaSchema.safeParse(persona).success).toBe(false);
});

it("accepts a delayed request policy with a valid accept decision", () => {
  expect(personaSchema.parse({
    friendRequest: { answer: "delayed", decision: "accept", after: "10s" },
  })).toEqual({
    friendRequest: { answer: "delayed", decision: "accept", after: "10s" },
  });
});

