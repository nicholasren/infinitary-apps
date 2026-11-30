import { describe, expect, it } from "vitest";
import { Scheduler } from "../orchestrator/scheduler";
import { openInMemoryDatabase } from "../storage/db";
import { ScheduleStore } from "../storage/scheduleStore";
import { createScheduleTools } from "./scheduleTools";

// INF-7712 part 4: the first mate makes one rule that runs at several times a
// day, as outside intake's three rounds become one rule.
describe("schedule_prompt", () => {
  function setup() {
    const store = new ScheduleStore(openInMemoryDatabase());
    const scheduler = new Scheduler({ store, notify: () => {}, broadcastEvent: () => {} });
    const [schedule] = createScheduleTools({
      create: (spec, prompt, extra) => scheduler.create(spec, prompt, true, extra.name),
      cancel: async () => false,
    });
    if (!schedule) throw new Error("no schedule_prompt");
    return { store, schedule };
  }

  it("saves one rule for every time daily_at lists", async () => {
    const { store, schedule } = setup();
    const answer = await schedule.run({
      prompt: "Outside intake round at {{scheduled time}}.",
      daily_at: "09:00, 14:00,20:00",
      time_zone: "America/Los_Angeles",
      name: "Outside intake",
    });
    expect(answer.text).toContain("every day at 09:00, 14:00 and 20:00 (America/Los_Angeles)");
    expect(store.list().map((rule) => rule.spec)).toEqual([
      {
        kind: "daily",
        hour: 9,
        minute: 0,
        alsoAt: [
          { hour: 14, minute: 0 },
          { hour: 20, minute: 0 },
        ],
        timeZone: "America/Los_Angeles",
      },
    ]);
  });

  it("refuses a list with a time that is not HH:MM, naming it", async () => {
    const { store, schedule } = setup();
    await expect(
      schedule.run({ prompt: "Outside intake round.", daily_at: "09:00, 2pm" }),
    ).rejects.toThrow('daily_at "2pm" is not HH:MM.');
    expect(store.list()).toEqual([]);
  });
});
