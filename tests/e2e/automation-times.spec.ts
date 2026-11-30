import { expect, test } from "@playwright/test";
import { automationWhenWords } from "@shared/automationWords";
import { scratchDir } from "../helpers/scratchDirs";
import { type LaunchedApp, launchApp } from "./launch";
import { settingsSection } from "./settings";
import { focusOn, pressKey, runFromSearch, typeInto, untilFocused } from "./windowKeys";

/**
 * INF-7712 part 4: one automation runs at several times a day, so a job such
 * as outside intake is one rule with one page of notes.
 *
 * - Promised result: by keys alone, a new automation that runs every day
 *   gains two more times with Add a time, reads as running at all three in
 *   the review, and is saved and turned on with all three; reopened, Remove
 *   takes one away and the save keeps the other two.
 * - Data: none before the launch; the rule is made in the journey.
 * - Completion signal: the review's words, then the rule as the app reads
 *   it (`automation.list`).
 * - Platform prerequisites: none beyond the hermetic launcher; the window's
 *   time fields follow its English (US) clock.
 * - Shared resources: none; its own userData and HOME.
 */

let launched: LaunchedApp | undefined;
test.afterEach(async () => {
  await launched?.close();
  launched = undefined;
});

test("an automation saved by keys runs at each of its times a day", async () => {
  launched = await launchApp({
    userDataDir: scratchDir("infinitary-automation-times-"),
    withMockProvider: true,
  });
  const { app, page } = launched;

  await runFromSearch(app, page, "settings.automation");
  const tab = settingsSection(page, "automation");
  const create = tab.locator("[data-automation-new]");
  await untilFocused(create);
  await pressKey(create, "Enter");
  const sheet = tab.locator('[data-automation-sheet="new"]');
  const name = sheet.locator("#automation-name");
  await focusOn(name);
  await typeInto(name, "Outside intake");
  await expect(sheet.locator("#automation-when")).toHaveValue("daily");
  const add = sheet.locator("[data-automation-add-time]");
  for (const [index, typed] of [
    [0, "0200P"],
    [1, "0800P"],
  ] as const) {
    await pressKey(add, "Enter");
    const field = sheet.locator(`[data-automation-also-time="${index}"]`);
    await untilFocused(field);
    await typeInto(field, typed);
  }
  await expect(sheet.locator("[data-automation-also-time]")).toHaveCount(2);
  const prompt = sheet.locator("#automation-prompt");
  await focusOn(prompt);
  await typeInto(prompt, "Outside intake round at {{scheduled time}}.");
  await pressKey(sheet.locator("[data-automation-enable]"), "Enter");
  const turnOn = sheet.locator("[data-automation-turn-on]");
  await untilFocused(turnOn);
  const three = [
    { hour: 14, minute: 0 },
    { hour: 20, minute: 0 },
  ];
  await expect(sheet.locator("[data-automation-review]")).toContainText(
    automationWhenWords({ kind: "daily", hour: 9, minute: 0, alsoAt: three }),
  );
  await pressKey(turnOn, "Enter");

  const specs = () =>
    page.evaluate(async () =>
      (await window.infinitary.automation.list()).rules.map((rule) => [rule.state, rule.spec]),
    );
  const every = (alsoAt: { hour: number; minute: number }[]) => [
    "enabled",
    expect.objectContaining({ kind: "daily", hour: 9, minute: 0, alsoAt }),
  ];
  await expect.poll(specs).toEqual([every(three)]);

  const id = await page.evaluate(
    async () => (await window.infinitary.automation.list()).rules[0]?.id ?? "",
  );
  const row = tab.locator(`[data-automation-row="${id}"]`);
  await expect(row).toBeVisible();
  await pressKey(row.getByRole("button").first(), "Enter");
  const saved = tab.locator(`[data-automation-sheet="${id}"]`);
  const remove = saved.locator('[data-automation-remove-time="0"]');
  await pressKey(remove, "Enter");
  await expect(saved.locator("[data-automation-also-time]")).toHaveCount(1);
  await pressKey(saved.locator("[data-automation-save]"), "Enter");
  await expect.poll(specs).toEqual([every([{ hour: 20, minute: 0 }])]);
});
