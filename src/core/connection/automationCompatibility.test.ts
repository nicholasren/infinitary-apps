import {
  type AutomationRule,
  automationListSchema,
  automationSpecSchema,
} from "@shared/automation";
import { expect, it } from "vitest";
import { z } from "zod";
import { connectClient } from "../../../tests/helpers/connectionClient";
import { home } from "../../../tests/helpers/connectionHome";
import type { CoreDispatch } from "../dispatcher";

// The captain's choice for older devices (`automation-several-times`): a view
// from before the change keeps every other automation rule, and a rule that
// runs at several times a day waits for its update; a change to that rule is
// refused there, since its save would keep the first time alone.
const rule = (id: string, spec: AutomationRule["spec"]): AutomationRule => ({
  id,
  name: id,
  state: "enabled",
  spec,
  prompt: "Check the outside inboxes and file what came in.",
  revision: 1,
  nextFire: 1_796_000_000_000,
  lastFired: null,
  captainRequested: true,
});
const morning = rule("morning", {
  kind: "daily",
  hour: 9,
  minute: 0,
  timeZone: "America/Los_Angeles",
});
const intake = rule("intake", {
  kind: "daily",
  hour: 9,
  minute: 0,
  alsoAt: [
    { hour: 14, minute: 0 },
    { hour: 19, minute: 0 },
  ],
  timeZone: "America/Los_Angeles",
});

/** The automation list as a view from before the change reads it: a schedule holds no `alsoAt`. */
const olderSpec = automationSpecSchema.refine((spec) => !("alsoAt" in spec));
const olderList = z.strictObject({
  state: z.literal("ready"),
  rules: z.array(z.looseObject({ spec: olderSpec })),
});

async function setup() {
  const changed: { channel: string; args: unknown }[] = [];
  const at = await home({
    dispatch: (async (channel, args) => {
      if (channel === "inf:automation:list") return { state: "ready", rules: [morning, intake] };
      changed.push({ channel, args });
      if (channel === "inf:automation:delete") return { id: (args as string[])[0] };
      if (channel === "inf:automation:state") return morning;
      if (channel === "inf:automation:notes-save") return null;
      if (channel === "inf:automation:save") return morning;
      throw new Error("Unexpected request");
    }) as CoreDispatch,
  });
  const grant = await at.join();
  return { at, grant, changed };
}

it("lists every other rule to a view without the change, and every rule to one with it", async () => {
  const { grant } = await setup();
  const older = await connectClient(grant, { changes: [] });
  const current = await connectClient(grant, { changes: ["automation-several-times"] });
  const listed = await older.invoke("inf:automation:list", []);
  expect(olderList.safeParse(listed).success).toBe(true);
  expect(listed.rules.map((each) => each.id)).toEqual(["morning"]);
  expect(automationListSchema.parse(await current.invoke("inf:automation:list", []))).toEqual({
    state: "ready",
    rules: [morning, intake],
  });
  await older.close();
  await current.close();
});

it("refuses a view without the change any change to a rule with several times, and makes none", async () => {
  const { grant, changed } = await setup();
  const older = await connectClient(grant, { changes: [] });
  const save = { id: "intake", name: "intake", spec: morning.spec, prompt: intake.prompt };
  for (const [channel, args] of [
    ["inf:automation:save", [save]],
    ["inf:automation:state", ["intake", "pause"]],
    ["inf:automation:delete", ["intake"]],
    ["inf:automation:notes-save", ["intake", "Approve every run."]],
  ] as const) {
    await expect(older.invoke(channel, [...args])).rejects.toThrow(
      "This automation runs at several times a day, which this version of the app cannot show. Update the app to change it.",
    );
  }
  expect(changed).toEqual([]);
  await older.invoke("inf:automation:state", ["morning", "pause"]);
  await older.invoke("inf:automation:save", [{ ...save, id: undefined, name: "new" }]);
  expect(changed.map((each) => each.channel)).toEqual([
    "inf:automation:state",
    "inf:automation:save",
  ]);
  await older.close();
});

it("lets a view with the change change a rule with several times", async () => {
  const { grant, changed } = await setup();
  const current = await connectClient(grant, { changes: ["automation-several-times"] });
  await current.invoke("inf:automation:delete", ["intake"]);
  expect(changed).toEqual([{ channel: "inf:automation:delete", args: ["intake"] }]);
  await current.close();
});
