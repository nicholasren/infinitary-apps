import type { FmEvent } from "@shared/events";
import type { DecisionRecord } from "@shared/provenance";
import { describe, expect, it } from "vitest";
import { openInMemoryDatabase } from "../storage/db";
import { FIRSTMATE_RECIPIENT, InboxStore } from "../storage/inboxStore";
import { type ScheduleSpec, ScheduleStore } from "../storage/scheduleStore";
import { seedTask } from "../tasks/seedTask";
import { TaskService } from "../tasks/taskService";
import { computeNextFire, missedOccurrences, Scheduler, scheduleText } from "./scheduler";
import { TICK_PERIOD_MS, Ticker } from "./ticker";
import { renderWake, type TypedWake } from "./wakes";

/** What the Firstmate's drain serves for a fired schedule: the wake, through the inbox. */
function served(wake: TypedWake): string {
  const inbox = new InboxStore(openInMemoryDatabase());
  inbox.enqueue(FIRSTMATE_RECIPIENT, wake, undefined, "scheduled");
  const [row] = inbox.allFor(FIRSTMATE_RECIPIENT);
  if (!row) throw new Error("the wake was not recorded");
  return renderWake(row);
}

function handledTurn(startedAt: number, inboxIds: number[], tasks: string[]): DecisionRecord {
  return {
    schema: 1,
    decision: "d-handled",
    startedAt,
    endedAt: startedAt + 1,
    producer: {
      actor: "firstmate",
      role: "firstmate",
      model: null,
      accountId: null,
      thinkingLevel: null,
    },
    contract: { version: "1", promptSha: null, toolsSha: null },
    trigger: "wake",
    served: {
      sessionFile: null,
      prompt: {
        textSha256: "",
        entryId: null,
        parentEntryId: null,
        frame: null,
        segments: inboxIds.map((inboxId) => ({
          kind: "wake",
          origin: "scheduled",
          length: 1,
          inboxId,
        })),
        prefix: null,
      },
      steers: [],
    },
    disposition: {
      outcome: "clean",
      error: null,
      inbox: "acked",
      asks: [],
      toolCalls: [],
      cards: [],
      tasks,
      verdict: null,
      outcomeId: null,
      handoffInboxId: null,
    },
  };
}

function setup() {
  const store = new ScheduleStore(openInMemoryDatabase());
  const fired: string[] = [];
  const origins: string[] = [];
  const events: FmEvent[] = [];
  const scheduler = new Scheduler({
    store,
    notify: (wake, origin) => {
      fired.push(served(wake));
      origins.push(origin);
    },
    broadcastEvent: (event) => events.push(event),
  });
  return { store, scheduler, fired, origins, events };
}

it("persists captain authority across a scheduler restart and carries it in typed wakes", () => {
  const store = new ScheduleStore(openInMemoryDatabase());
  const scheduler = new Scheduler({ store, notify: () => {}, broadcastEvent: () => {} });
  const requested = scheduler.create({ kind: "every", minutes: 30 }, "a captain request", true);
  // A reminder Firstmate set for itself: a one-time one, since a recurring
  // rule nobody directed waits as a draft.
  const autonomous = scheduler.create(
    { kind: "once", at: Date.now() + 30 * 60_000 },
    "an autonomous reminder",
  );
  const wakes: TypedWake[] = [];
  const restarted = new Scheduler({
    store,
    notify: (wake) => wakes.push(wake),
    broadcastEvent: () => {},
  });
  restarted.tick(Math.max(requested.nextFire, autonomous.nextFire));
  expect(wakes.map((wake) => wake.facts)).toEqual([
    {
      kind: "scheduled",
      prompt: "a captain request",
      catchUp: false,
      captainRequested: true,
      run: expect.any(Number),
      rule: { id: requested.id },
    },
    {
      kind: "scheduled",
      prompt: "an autonomous reminder",
      catchUp: false,
      captainRequested: false,
      run: expect.any(Number),
      rule: { id: autonomous.id },
    },
  ]);
});

describe("computeNextFire", () => {
  it("advances a recurring schedule from the given moment", () => {
    expect(computeNextFire({ kind: "every", minutes: 30 }, 1_000_000)).toBe(
      1_000_000 + 30 * 60_000,
    );
  });

  it("picks today's daily time when still ahead, tomorrow's otherwise", () => {
    const base = new Date(2026, 7, 19, 8, 0, 0, 0).getTime();
    const next = computeNextFire({ kind: "daily", hour: 9, minute: 30 }, base);
    expect(new Date(next).getHours()).toBe(9);
    expect(new Date(next).getMinutes()).toBe(30);
    expect(next - base).toBeLessThan(24 * 60 * 60 * 1000);
    const past = computeNextFire({ kind: "daily", hour: 7, minute: 0 }, base);
    expect(new Date(past).getDate()).toBe(20);
  });
});

// INF-7712 part 4: one rule runs a job several times a day, so outside
// intake's 9 AM, 2 PM and 8 PM rounds are one rule with one page of notes.
describe("several times a day", () => {
  const zone = "America/Los_Angeles";
  // Monday, November 30, 2026, in Los Angeles (UTC-8).
  const at = (day: number, hour: number) => Date.UTC(2026, 10, day, hour + 8, 0);
  const intake: ScheduleSpec = {
    kind: "daily",
    hour: 9,
    minute: 0,
    alsoAt: [
      { hour: 20, minute: 0 },
      { hour: 14, minute: 0 },
    ],
    timeZone: zone,
  };

  it("runs at each time in the day's order, then the first time the next day", () => {
    expect(computeNextFire(intake, at(30, 8))).toBe(at(30, 9));
    expect(computeNextFire(intake, at(30, 9))).toBe(at(30, 14));
    expect(computeNextFire(intake, at(30, 14))).toBe(at(30, 20));
    expect(computeNextFire(intake, at(30, 20))).toBe(at(31, 9));
    expect(missedOccurrences(intake, at(30, 9), at(30, 21))).toBe(2);
  });

  it("runs a weekly rule's further times only on its days", () => {
    // Monday and Wednesday.
    const weekly: ScheduleSpec = {
      kind: "weekly",
      days: [1, 3],
      hour: 9,
      minute: 0,
      alsoAt: [{ hour: 14, minute: 0 }],
      timeZone: zone,
    };
    expect(computeNextFire(weekly, at(30, 10))).toBe(at(30, 14));
    // Wednesday, December 2, at 9:00 AM.
    expect(computeNextFire(weekly, at(30, 14))).toBe(Date.UTC(2026, 11, 2, 17, 0));
  });

  it("keeps every time through a restart, and refuses a time given twice", () => {
    const db = openInMemoryDatabase();
    const options = { notify: () => {}, broadcastEvent: () => {}, now: () => at(30, 10) };
    const first = new Scheduler({ store: new ScheduleStore(db), ...options });
    const rule = first.create(intake, "Outside intake round at {{scheduled time}}.", true);
    const reread = new ScheduleStore(db).get(rule.id);
    expect(reread?.spec).toEqual(intake);
    expect(reread?.nextFire).toBe(at(30, 14));
    expect(scheduleText(intake)).toBe(`every day at 09:00, 14:00 and 20:00 (${zone})`);
    expect(() =>
      first.create({ ...intake, alsoAt: [{ hour: 9, minute: 0 }] }, "Outside intake round.", true),
    ).toThrow("09:00 is in the schedule twice");
    // The last time is 15 minutes from the next day's first at the least, as a repeating rule is.
    expect(() =>
      first.create(
        { kind: "daily", hour: 0, minute: 5, alsoAt: [{ hour: 23, minute: 55 }], timeZone: zone },
        "Outside intake round.",
        true,
      ),
    ).toThrow("at least 15 minutes apart; 23:55 is closer to the next");
    const once = first.create(
      { kind: "daily", hour: 9, minute: 0, timeZone: zone },
      "Morning digest.",
      true,
    );
    expect(new ScheduleStore(db).get(once.id)?.spec).toEqual({
      kind: "daily",
      hour: 9,
      minute: 0,
      timeZone: zone,
    });
  });

  it("keeps a run waiting when the rule is saved with the same times", () => {
    const db = openInMemoryDatabase();
    let now = at(30, 10);
    const scheduler = new Scheduler({
      store: new ScheduleStore(db),
      notify: () => {},
      broadcastEvent: () => {},
      now: () => now,
    });
    const rule = scheduler.create(intake, "Outside intake round.", true);
    // 2:00 PM passed with no tick yet; Settings saves the rule as it reads it.
    now = at(30, 15);
    const saved = new ScheduleStore(db).get(rule.id);
    scheduler.update(rule.id, {
      spec: {
        kind: "daily",
        timeZone: zone,
        alsoAt: [
          { minute: 0, hour: 20 },
          { minute: 0, hour: 14 },
        ],
        minute: 0,
        hour: 9,
      },
    });
    const after = new ScheduleStore(db).get(rule.id);
    expect(after?.nextFire).toBe(at(30, 14));
    expect(after?.revision).toBe(saved?.revision);
  });

  // A spring clock change skips 2:00 to 3:00 AM in Los Angeles on March 14,
  // 2027, so a 2:15 and a 2:45 run both fall at 3:00 AM (10:00 UTC).
  it("counts both times a clock change moves onto one instant", () => {
    const night: ScheduleSpec = {
      kind: "daily",
      hour: 2,
      minute: 15,
      alsoAt: [{ hour: 2, minute: 45 }],
      timeZone: zone,
    };
    const three = Date.UTC(2027, 2, 14, 10, 0);
    expect(computeNextFire(night, three - 60_000)).toBe(three);
    expect(missedOccurrences(night, three, three + 60_000)).toBe(1);
  });

  it("refuses to preview times it would refuse to save, with the save's words", () => {
    const scheduler = new Scheduler({
      store: new ScheduleStore(openInMemoryDatabase()),
      notify: () => {},
      broadcastEvent: () => {},
      now: () => at(30, 10),
    });
    expect(scheduler.preview(intake)).toEqual([at(30, 14), at(30, 20), at(31, 9)]);
    expect(() => scheduler.preview({ ...intake, alsoAt: [{ hour: 9, minute: 0 }] })).toThrow(
      "09:00 is in the schedule twice",
    );
    expect(() => scheduler.preview({ ...intake, alsoAt: [{ hour: 9, minute: 10 }] })).toThrow(
      "at least 15 minutes apart; 09:00 is closer to the next",
    );
    const everyMinute = Array.from({ length: 24 * 60 - 1 }, (_, i) => ({
      hour: Math.floor((i + 1) / 60),
      minute: (i + 1) % 60,
    }));
    expect(() => scheduler.preview({ ...intake, alsoAt: everyMinute })).toThrow(
      "at least 15 minutes apart",
    );
  });

  // A rule made before time zones runs by this computer's clock, whose 2:30
  // AM on the spring change is 3:30 AM; catch-up counts by that clock too.
  it("counts a rule made before time zones by this computer's clock", () => {
    const zone = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
    try {
      const legacy: ScheduleSpec = { kind: "daily", hour: 2, minute: 30 };
      // March 13, 2027, 2:30 AM PST, to March 14, 3:15 AM PDT.
      expect(
        missedOccurrences(legacy, Date.UTC(2027, 2, 13, 10, 30), Date.UTC(2027, 2, 14, 10, 15)),
      ).toBe(0);
      expect(
        missedOccurrences(legacy, Date.UTC(2027, 2, 13, 10, 30), Date.UTC(2027, 2, 14, 10, 30)),
      ).toBe(1);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });
});

describe("Scheduler (R3)", () => {
  it("creates with a feed line and fires the prompt into the notify seam", () => {
    const { scheduler, fired, origins, events } = setup();
    const record = scheduler.create(
      { kind: "every", minutes: 30 },
      "check the release dashboard",
      true,
    );
    const note = events.find((event) => event.type === "firstmate_note");
    expect(note && "text" in note ? note.text : "").toContain("Scheduled - every 30 minutes");

    scheduler.tick(record.nextFire - 1000);
    expect(fired).toEqual([]);
    scheduler.tick(record.nextFire + 1000);
    expect(fired).toEqual([
      `[fm-op] scheduled by automation ${record.id}: check the release dashboard`,
    ]);
    // The fire is stamped scheduled - the stamp is what gates note creation.
    expect(origins).toEqual(["scheduled"]);
  });

  it("advances a recurring fire from now, so an overdue schedule fires once", () => {
    const { scheduler, store, fired } = setup();
    const record = scheduler.create({ kind: "every", minutes: 30 }, "recurring check", true);
    // Three intervals pass unseen (the app was closed); one catch-up fire.
    const later = record.nextFire + 3 * 30 * 60_000;
    scheduler.tick(later, { catchUp: true });
    expect(fired).toEqual([
      `[fm-op] scheduled by automation ${record.id} (catch-up - missed while Infinitary was closed; 3 more occurrences folded in): recurring check`,
    ]);
    // The next fire is a full interval from now, not from the missed past.
    expect(store.get(record.id)?.nextFire).toBe(later + 30 * 60_000);
  });

  it("fires a one-shot once and retires it", () => {
    const { scheduler, store, fired } = setup();
    const at = Date.now() + 60_000;
    const record = scheduler.create({ kind: "once", at }, "remind me about the cert");
    scheduler.tick(at + 1);
    scheduler.tick(at + 2);
    expect(fired).toHaveLength(1);
    // It is done while its delivery waits, and never fires a second time.
    expect(store.get(record.id)?.state).toBe("completed");
  });

  it("removes a one-time rule from Automation once Firstmate's turn handled it", () => {
    const db = openInMemoryDatabase();
    const store = new ScheduleStore(db);
    const inbox = new InboxStore(db);
    const events: FmEvent[] = [];
    const scheduler = new Scheduler({
      store,
      notify: (wake, origin) => inbox.enqueue(FIRSTMATE_RECIPIENT, wake, undefined, origin),
      inbox,
      broadcastEvent: (event) => events.push(event),
    });
    const at = Date.now() + 60_000;
    const once = scheduler.create({ kind: "once", at }, "remind me about the cert", true, "Cert");
    scheduler.tick(at + 1);
    // Fired, its prompt still waiting for Firstmate: it stays listed, as done.
    expect(scheduler.rules().map((rule) => [rule.id, rule.state])).toEqual([
      [once.id, "completed"],
    ]);
    const [row] = inbox.allFor(FIRSTMATE_RECIPIENT);
    if (!row) throw new Error("the fire was not delivered");

    scheduler.noteDecision({
      schema: 1,
      decision: "d1",
      startedAt: at + 2,
      endedAt: at + 3,
      producer: {
        actor: "firstmate",
        role: "firstmate",
        model: null,
        accountId: null,
        thinkingLevel: null,
      },
      contract: { version: "1", promptSha: null, toolsSha: null },
      trigger: "wake",
      served: {
        sessionFile: null,
        prompt: {
          textSha256: "",
          entryId: null,
          parentEntryId: null,
          frame: null,
          segments: [{ kind: "wake", origin: "scheduled", length: 1, inboxId: row.id }],
          prefix: null,
        },
        steers: [],
      },
      disposition: {
        outcome: "clean",
        error: null,
        inbox: "acked",
        asks: [],
        toolCalls: [],
        cards: [],
        tasks: [],
        verdict: null,
        outcomeId: null,
        handoffInboxId: null,
      },
    });
    // Handled: the rule and its history leave Automation, and the feed says so.
    expect(scheduler.rules()).toEqual([]);
    expect(scheduler.history(once.id)).toEqual([]);
    expect(events.at(-1)).toEqual({
      type: "firstmate_note",
      text: "Automation finished and removed - Cert",
    });
  });

  // The captain's ask: "An automation's history lists each run's own tasks
  // once" - two rules due at 3 AM, handled in one turn, each listed both
  // runs' tasks (INF-1582's audit).
  it("links each run a turn handled to the tasks its own rule started, not the other's", () => {
    const db = openInMemoryDatabase();
    const store = new ScheduleStore(db);
    const inbox = new InboxStore(db);
    const tasks = new TaskService({ db, strict: true });
    const scheduler = new Scheduler({
      store,
      notify: (wake, origin) => inbox.enqueue(FIRSTMATE_RECIPIENT, wake, undefined, origin),
      inbox,
      broadcastEvent: () => {},
      startedBy: (taskId) => tasks.capture.automationStart(taskId),
    });
    const at3 = { kind: "daily", hour: 3, minute: 0, timeZone: "America/Los_Angeles" } as const;
    const audit = scheduler.create(
      at3,
      "Audit my sessions over the past 24h and propose product improvements.",
      true,
      "Nightly session audit",
    );
    const velocity = scheduler.create(
      at3,
      "Find what slowed development over the past 24h and propose fixes.",
      true,
      "Nightly development velocity audit",
    );
    scheduler.tick(Math.max(audit.nextFire, velocity.nextFire) + 1);
    const rows = inbox.allFor(FIRSTMATE_RECIPIENT);
    expect(rows).toHaveLength(2);

    // One turn reads both runs, starts one task for each and steers an
    // existing task neither run started.
    const startedAt = Date.now();
    seedTask(tasks, { id: "audit-task", title: "Audit last day's sessions", status: "running" });
    const auditRun = store.runByInbox(rows[0]?.id ?? 0);
    expect(auditRun?.scheduleId).toBe(audit.id);
    tasks.capture.saveOrigin("audit-task", {
      kind: "automation",
      ruleId: audit.id,
      run: auditRun?.id,
    });
    // INF-7712 part 1: work filed from the audit's report keeps its run, and
    // a task an older run of the same rule led to is not this run's.
    seedTask(tasks, { id: "fix-task", title: "Fix the stale session reader", status: "running" });
    tasks.capture.saveOrigin("fix-task", { kind: "report", taskId: "audit-task" });
    seedTask(tasks, { id: "older-task", title: "Audit the week's sessions", status: "running" });
    tasks.capture.saveOrigin("older-task", {
      kind: "automation",
      ruleId: audit.id,
      run: (auditRun?.id ?? 0) + 1_000,
    });
    seedTask(tasks, {
      id: "velocity-task",
      title: "Audit development velocity",
      status: "running",
    });
    tasks.capture.saveOrigin("velocity-task", { kind: "automation", ruleId: velocity.id });
    seedTask(tasks, { id: "steered-task", title: "Fix the alpha notes", status: "running" });
    scheduler.noteDecision(
      handledTurn(
        startedAt,
        rows.map((row) => row.id),
        ["audit-task", "velocity-task", "steered-task", "fix-task", "older-task"],
      ),
    );

    expect(scheduler.history(audit.id).map((run) => [run.state, run.tasks])).toEqual([
      ["handled", ["audit-task", "fix-task"]],
    ]);
    expect(scheduler.history(velocity.id).map((run) => [run.state, run.tasks])).toEqual([
      ["handled", ["velocity-task"]],
    ]);
  });

  // INF-7712 part 1: a turn that served one run lists what it touched, but a
  // task kept with another run of the rule is that run's alone.
  it("leaves a task kept with another run out of a turn that served one run", () => {
    const db = openInMemoryDatabase();
    const store = new ScheduleStore(db);
    const inbox = new InboxStore(db);
    const tasks = new TaskService({ db, strict: true });
    const scheduler = new Scheduler({
      store,
      notify: (wake, origin) => inbox.enqueue(FIRSTMATE_RECIPIENT, wake, undefined, origin),
      inbox,
      broadcastEvent: () => {},
      startedBy: (taskId) => tasks.capture.automationStart(taskId),
    });
    const audit = scheduler.create(
      { kind: "daily", hour: 3, minute: 0, timeZone: "America/Los_Angeles" },
      "Audit my sessions over the past 24h and propose product improvements.",
      true,
      "Nightly session audit",
    );
    scheduler.tick(audit.nextFire + 1);
    const rows = inbox.allFor(FIRSTMATE_RECIPIENT);
    const run = store.runByInbox(rows[0]?.id ?? 0);
    const startedAt = Date.now();
    seedTask(tasks, { id: "this-run", title: "Audit last day's sessions", status: "running" });
    tasks.capture.saveOrigin("this-run", { kind: "automation", ruleId: audit.id, run: run?.id });
    seedTask(tasks, { id: "older-run", title: "Audit the week's sessions", status: "running" });
    tasks.capture.saveOrigin("older-run", {
      kind: "automation",
      ruleId: audit.id,
      run: (run?.id ?? 0) + 1_000,
    });
    seedTask(tasks, { id: "steered-task", title: "Fix the alpha notes", status: "running" });
    scheduler.noteDecision(
      handledTurn(
        startedAt,
        rows.map((row) => row.id),
        ["this-run", "older-run", "steered-task"],
      ),
    );
    expect(scheduler.history(audit.id).map((entry) => entry.tasks)).toEqual([
      ["this-run", "steered-task"],
    ]);
  });

  it("enforces the recurring floor and future one-shots", () => {
    const { scheduler } = setup();
    expect(() => scheduler.create({ kind: "every", minutes: 5 }, "too eager")).toThrow(
      /at most every 15 minutes/,
    );
    expect(() => scheduler.create({ kind: "once", at: Date.now() - 1000 }, "too late")).toThrow(
      /future time/,
    );
    expect(() => scheduler.create({ kind: "every", minutes: 15 }, "  ")).toThrow(/needs a prompt/);
  });

  it("cancels with a feed line and is idempotent", () => {
    const { scheduler, events } = setup();
    const record = scheduler.create({ kind: "every", minutes: 60 }, "hourly check");
    expect(scheduler.cancel(record.id)).toBe(true);
    expect(scheduler.cancel(record.id)).toBe(false);
    const cancelNote = events.filter(
      (event) => event.type === "firstmate_note" && event.text.includes("cancelled"),
    );
    expect(cancelNote).toEqual([
      { type: "firstmate_note", text: "Schedule cancelled - hourly check" },
    ]);
    expect(scheduler.list()).toEqual([]);
  });

  // INF-752: a change the dispatcher runs (Settings → Automation, or the
  // first mate's catalog line) says its words as the dispatcher's trail, so
  // Activity shows one line naming who made it, never a second of its own.
  it("gives a change's words to a caller that keeps its trail, and adds no line of its own", () => {
    const { scheduler, events } = setup();
    const said: string[] = [];
    const say = (text: string) => {
      said.push(text);
    };
    const rule = scheduler.create(
      { kind: "every", minutes: 60 },
      "hourly check",
      false,
      "Hourly",
      undefined,
      { say },
    );
    scheduler.update(rule.id, {}, { enable: true, say });
    scheduler.pause(rule.id, { say });
    scheduler.resume(rule.id, { say });
    scheduler.pauseAll({ say });
    scheduler.cancel(rule.id, { say });
    expect(said).toEqual([
      "Automation saved as a draft - every 60 minutes: hourly check",
      "Automation turned on - every 60 minutes: hourly check",
      "Automation paused - Hourly",
      "Automation resumed - Hourly",
      "Automation paused - 1 rule",
      "Schedule cancelled - hourly check",
    ]);
    expect(events).toEqual([]);
  });

  it("runs on the host's ticker and clock: one catch-up at start, then each tick, until stopped", () => {
    const { store } = setup();
    let clock = Date.UTC(2026, 8, 26, 12);
    const fired: string[] = [];
    const scheduler = new Scheduler({
      store,
      notify: (wake) => fired.push(served(wake)),
      broadcastEvent: () => {},
      now: () => clock,
    });
    const record = scheduler.create({ kind: "every", minutes: 30 }, "ticker check", true);
    expect(record.nextFire).toBe(clock + 30 * 60_000);
    const ticker = new Ticker({ now: () => clock, timers: { repeat: () => 0, cancel: () => {} } });

    // Overdue at boot: the catch-up fires once, before any tick.
    clock = record.nextFire + 1;
    scheduler.start(ticker);
    scheduler.start(ticker);
    expect(fired).toEqual([
      `[fm-op] scheduled by automation ${record.id} (catch-up - missed while Infinitary was closed): ticker check`,
    ]);

    clock += 30 * 60_000;
    ticker.tick();
    expect(fired).toHaveLength(2);
    expect(fired[1]).toBe(`[fm-op] scheduled by automation ${record.id}: ticker check`);

    // Stopped, the schedule leaves the ticker; the name is free again.
    scheduler.stop();
    clock += 30 * 60_000;
    ticker.tick();
    expect(fired).toHaveLength(2);
    expect(() => ticker.register("schedules", TICK_PERIOD_MS, () => {})).not.toThrow();
  });
});
