import {
  AUTOMATION_UNREADABLE,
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
// runs at several times a day waits for its update. The refusal of a change
// to that rule is the core's, judged on the saved rule (core.settings.test.ts).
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

function setup(list: unknown) {
  return home({
    dispatch: (async (channel) => {
      if (channel === "inf:automation:list") return list;
      throw new Error("Unexpected request");
    }) as CoreDispatch,
  });
}

it("lists every other rule to a view without the change, and every rule to one with it", async () => {
  const grant = await (await setup({ state: "ready", rules: [morning, intake] })).join();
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

it("leaves a rule with several times out of the rules last read, when the list cannot be read", async () => {
  const unavailable = {
    state: "unavailable",
    reason: AUTOMATION_UNREADABLE,
    rules: [morning, intake],
  };
  const grant = await (await setup(unavailable)).join();
  const older = await connectClient(grant, { changes: [] });
  expect(await older.invoke("inf:automation:list", [])).toEqual({
    ...unavailable,
    rules: [morning],
  });
  await older.close();
});
