/**
 * The host's tag waits (docs/task-record.md, "A tag wait"; INF-7716's
 * approved plan, Part 1, "Wait on a tag"). Each case builds real git: a bare
 * origin, an upstream clone where work merges and tags are made and pushed,
 * and the project's folder, which never fetches main, so the app's own tag
 * fetch is what brings each merge in. Tags are named like this project's
 * own: v0.8.14-alpha.88 for a desktop alpha, phone-v0.24.0 for a phone build.
 */

import { execFileSync } from "node:child_process";
import * as m from "@shared/i18n/messages.generated";
import { describe, expect, it, vi } from "vitest";
import { fakeCrewmate, setup } from "../../../tests/helpers/crewHarness";
import { freshDatabase } from "../../../tests/helpers/database";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";
import type { KindClassifier } from "../routing/kindClassifier";
import { ScheduleStore } from "../storage/scheduleStore";
import { queueWaitOf } from "../tasks/queueWait";
import { seedTask } from "../tasks/seedTask";
import { fetchTagCommits } from "../workspace/projectTags";
import { seedProject } from "../workspace/seedProject";
import { WorkspaceService } from "../workspace/workspaceService";
import { Scheduler } from "./scheduler";
import { TagWaits } from "./tagWaits";
import { TASK_EVENTS_ID, TASK_TAGGED_EVENT, withTaskEvents } from "./taskEvents";
import { Ticker } from "./ticker";

// This file chains real git and is not about the utility-QoS clamp, so what
// the product spawns runs at this run's own priority (tests/helpers/unclampedQos.ts).
vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

// Each fetch of tag commits is counted, and still made.
vi.mock("../workspace/projectTags", async (importOriginal) => {
  const real = await importOriginal<typeof import("../workspace/projectTags")>();
  return { ...real, fetchTagCommits: vi.fn(real.fetchTagCommits) };
});

const IDENTITY = ["-c", "user.name=Test", "-c", "user.email=test@localhost"];
const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-C", dir, ...IDENTITY, ...args], { encoding: "utf8" }).trim();

/** Project shop with its origin, an upstream clone that merges and tags, and its folder. */
function shop(classifier?: KindClassifier) {
  const crewmate = fakeCrewmate();
  const h = setup(crewmate, { realWorkspace: true, ...(classifier ? { classifier } : {}) });
  const origin = scratchDir("infinitary-tag-origin-");
  git(origin, "init", "--bare", "--initial-branch=main");
  const upstream = scratchDir("infinitary-tag-upstream-");
  git(upstream, "clone", "--quiet", origin, ".");
  git(upstream, "commit", "--allow-empty", "-m", "init");
  git(upstream, "push", "--quiet", "origin", "HEAD:main");
  const folder = scratchDir("infinitary-tag-folder-");
  git(folder, "clone", "--quiet", "--no-tags", origin, ".");
  seedProject(h.db, { id: "shop", name: "shop", path: folder, origin, delivery: "direct-pr" });

  /** A merge on origin's main, recorded as the task's merge commit, and the task closed merged. */
  const merge = (id: string, title: string, parent?: string) => {
    git(upstream, "commit", "--allow-empty", "-m", title);
    git(upstream, "push", "--quiet", "origin", "HEAD:main");
    seedTask(h.tasks, {
      id,
      title,
      status: "queued",
      startPolicy: "on-request",
      repoId: "shop",
      ...(parent ? { parentId: parent } : {}),
    });
    seedDelivery(h.tasks, id, { mergedSha: git(upstream, "rev-parse", "HEAD") });
    h.tasks.close(id, { status: "done", reason: "merged", actor: "host" });
  };
  /** A tag at upstream's main as it stands, annotated as a release run makes one, pushed to origin. */
  const tag = (name: string) => {
    git(upstream, "tag", "-a", name, "-m", name);
    git(upstream, "push", "--quiet", "origin", `refs/tags/${name}`);
  };
  const notify = vi.fn();
  const scheduler = new Scheduler({
    store: new ScheduleStore(freshDatabase()),
    notify,
    broadcastEvent: () => {},
    now: () => Date.now(),
    events: withTaskEvents(h.tasks, undefined, h.supervisor.inPlaceWork.tagWaits),
  });
  const wait = (filter: Record<string, string>) =>
    scheduler.create(
      { kind: "event", integration: TASK_EVENTS_ID, event: TASK_TAGGED_EVENT, filter },
      "Tell the issue which tag holds the fix.",
      true,
    );
  /** The rule looks now, as on its five-minute tick; the summaries of each run it fired. */
  const look = async () => {
    scheduler.lookNow(TASK_EVENTS_ID);
    await scheduler.settled();
    return notify.mock.calls.map(([wake]) => JSON.stringify(wake));
  };
  return { ...h, crewmate, folder, upstream, merge, tag, scheduler, wait, look, notify };
}

describe("a tag wait (INF-7716 Part 1)", () => {
  // Plan: "It fires once when, for every named task, every merged part has its merge
  // commit in the history of one tag matching the expression; the event names that tag."
  it("fires once a matching tag holds the merge, names that tag, and never before or twice", async () => {
    const h = shop();
    h.tag("v0.8.14-alpha.87");
    h.merge("fix", "Fix the negative reading");
    h.wait({ tasks: "fix", tag: "^v[0-9]" });
    expect(await h.look()).toEqual([]);

    h.tag("v0.8.14-alpha.88");
    const fired = await h.look();
    expect(fired).toHaveLength(1);
    expect(fired[0]).toContain("reached tag v0.8.14-alpha.88 in shop");
    expect(fired[0]).not.toContain("alpha.87");

    h.tag("v0.8.14-alpha.89");
    expect(await h.look()).toHaveLength(1);
  });

  // Plan tests: "a phone-v0.24.0 tag does not fire a ^v[0-9] wait".
  it("leaves a tag of another kind out, and with no expression takes the first tag of any kind", async () => {
    const h = shop();
    h.merge("fix", "Fix the negative reading");
    h.tag("phone-v0.24.0");
    h.wait({ tasks: "fix", tag: "^v[0-9]" });
    expect(await h.look()).toEqual([]);

    h.wait({ tasks: "fix" });
    const any = await h.look();
    expect(any).toHaveLength(1);
    expect(any[0]).toContain("reached tag phone-v0.24.0 in shop");

    h.tag("v0.8.15-alpha.1");
    const desktop = await h.look();
    expect(desktop).toHaveLength(2);
    expect(desktop[1]).toContain("reached tag v0.8.15-alpha.1 in shop");
  });

  // Plan: "An expression that does not compile is refused when the wait is made."
  it("refuses an expression that does not compile and a key that names no task, saving nothing", () => {
    const h = shop();
    h.merge("fix", "Fix the negative reading");
    expect(() => h.wait({ tasks: "fix", tag: "^v[0-9" })).toThrow(
      'The tag expression "^v[0-9" is not a regular expression',
    );
    expect(() => h.wait({ tasks: "fix, INF-404404" })).toThrow('No task is named "INF-404404"');
    expect(() => h.wait({ tag: "^v[0-9]" })).toThrow("Name the Tasks for this event.");
    expect(h.scheduler.rules()).toEqual([]);
    expect(h.wait({ tasks: "fix", tag: "^v\\d+\\.\\d+\\.\\d+$" }).state).toBe("enabled");
  });

  // Plan: the expression "is refused when the wait is made", a hold's wait included.
  it("refuses a hold on the same wait for the same reasons, leaving the task unheld", async () => {
    const h = shop();
    h.merge("fix", "Fix the negative reading");
    seedTask(h.tasks, {
      id: "answer",
      title: "Answer the issue",
      status: "idle",
      repoId: "shop",
    });
    h.supervisor.holdRules.bindRules(h.scheduler);
    const hold = (filter: Record<string, string>) =>
      h.supervisor.holdRules.hold("answer", {
        until: Date.now() + 86_400_000,
        reason: "Answer once the fix is in a release.",
        onEvent: { integration: TASK_EVENTS_ID, event: TASK_TAGGED_EVENT, filter },
      });
    const badExpression = await hold({ tasks: "fix", tag: "^v[0-9" });
    expect(badExpression.ok).toBe(false);
    expect(badExpression.text).toContain('The tag expression "^v[0-9" is not a regular expression');
    const unknown = await hold({ tasks: "fix, INF-404404" });
    expect(unknown.ok).toBe(false);
    expect(unknown.text).toContain('No task is named "INF-404404"');
    expect(h.scheduler.rules()).toEqual([]);
    expect(h.tasks.get("answer")?.gate ?? null).toBeNull();
    expect((await hold({ tasks: "fix", tag: "^v[0-9]" })).ok).toBe(true);
  });

  // Plan: "a parent waits for all its merged parts"; "A part closed with nothing merged adds nothing."
  it("waits on a parent until one tag holds every merged part, a dropped part adding nothing", async () => {
    const h = shop();
    seedTask(h.tasks, { id: "move", title: "Move the meter", status: "queued", repoId: "shop" });
    h.merge("move-1", "Move the reader", "move");
    h.tag("v0.8.14-alpha.88");
    h.merge("move-2", "Move the writer", "move");
    seedTask(h.tasks, {
      id: "move-3",
      title: "Move the docs",
      status: "queued",
      repoId: "shop",
      parentId: "move",
    });
    h.tasks.close("move-3", { status: "dropped", reason: "cancelled", actor: "host" });
    h.tasks.close("move", { status: "done", reason: "finished", actor: "host" });
    h.wait({ tasks: "move", tag: "^v[0-9]" });
    expect(await h.look()).toEqual([]);

    h.tag("v0.8.14-alpha.89");
    const fired = await h.look();
    expect(fired).toHaveLength(1);
    expect(fired[0]).toContain("reached tag v0.8.14-alpha.89 in shop");
  });

  // Plan: "The app's watcher looks every 5 minutes ... It keeps no memory of seen tags: a tag
  // that arrived while the app was closed fires its wait at the first look"; "It fires once".
  it("keeps a saved rule across a restart, fires it on the five-minute tick, then completes it for good", async () => {
    const h = shop();
    h.merge("fix", "Fix the negative reading");
    const db = freshDatabase();
    const before = new Scheduler({
      store: new ScheduleStore(db),
      notify: () => {},
      broadcastEvent: () => {},
      now: () => Date.now(),
      events: withTaskEvents(h.tasks, undefined, h.supervisor.inPlaceWork.tagWaits),
    });
    const rule = before.create(
      {
        kind: "event",
        integration: TASK_EVENTS_ID,
        event: TASK_TAGGED_EVENT,
        filter: { tasks: "fix", tag: "^v[0-9]" },
      },
      "Tell the issue which tag holds the fix.",
      true,
    );
    before.lookNow(TASK_EVENTS_ID);
    await before.settled();
    before.stop();
    // The tag comes while the app is closed.
    h.tag("v0.8.14-alpha.88");

    // The app starts again: a new tag reader and scheduler over the same saved rules, on a manual clock.
    let clock = Date.now();
    const reader = new TagWaits(
      { tasks: h.tasks, repos: h.repos, workspace: new WorkspaceService(h.paths) },
      { now: () => clock, sweepGates: async () => {} },
    );
    const notify = vi.fn();
    const store = new ScheduleStore(db);
    const after = new Scheduler({
      store,
      notify,
      broadcastEvent: () => {},
      now: () => clock,
      events: withTaskEvents(h.tasks, undefined, reader),
    });
    const ticker = new Ticker({ now: () => clock, timers: { repeat: () => 0, cancel: () => {} } });
    after.start(ticker);
    const minutes = async (count: number) => {
      for (let minute = 0; minute < count; minute++) {
        clock += 60_000;
        ticker.tick();
        await after.settled();
      }
    };
    await minutes(5);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(notify.mock.calls[0]?.[0])).toContain(
      "reached tag v0.8.14-alpha.88 in shop",
    );
    expect(store.get(rule.id)?.state).toBe("completed");

    // The tag it named goes and a later one holds the fix: the completed rule says nothing more.
    git(h.upstream, "push", "--quiet", "origin", ":refs/tags/v0.8.14-alpha.88");
    h.tag("v0.8.14-alpha.90");
    await minutes(10);
    expect(notify).toHaveBeenCalledTimes(1);
    after.stop();
  });

  // Plan: "a folder with no origin reads its own tags".
  it("reads a project folder's own tags when it has no origin", async () => {
    const h = setup(fakeCrewmate(), { realWorkspace: true });
    const folder = scratchDir("infinitary-tag-local-");
    git(folder, "init", "--quiet", "--initial-branch=main");
    git(folder, "commit", "--allow-empty", "-m", "init");
    seedProject(h.db, { id: "notes", name: "notes", path: folder, delivery: "direct-pr" });
    git(folder, "commit", "--allow-empty", "-m", "Keep the notes sorted");
    seedTask(h.tasks, {
      id: "sort",
      title: "Keep the notes sorted",
      status: "queued",
      repoId: "notes",
    });
    seedDelivery(h.tasks, "sort", { mergedSha: git(folder, "rev-parse", "HEAD") });
    h.tasks.close("sort", { status: "done", reason: "merged", actor: "host" });
    const sort = h.tasks.get("sort");
    if (!sort) throw new Error("the task is gone");
    const reader = h.supervisor.inPlaceWork.tagWaits;
    expect(await reader.holding([sort], "^v[0-9]")).toBeUndefined();
    git(folder, "tag", "v1.0.0");
    // A tag belongs to one project, so work merged in two never reaches one, though each has a v1.0.0.
    const pad = scratchDir("infinitary-tag-pad-");
    git(pad, "init", "--quiet", "--initial-branch=main");
    git(pad, "commit", "--allow-empty", "-m", "Open the pad");
    git(pad, "tag", "v1.0.0");
    seedProject(h.db, { id: "pad", name: "pad", path: pad, delivery: "direct-pr" });
    seedTask(h.tasks, { id: "open", title: "Open the pad", status: "queued", repoId: "pad" });
    seedDelivery(h.tasks, "open", { mergedSha: git(pad, "rev-parse", "HEAD") });
    h.tasks.close("open", { status: "done", reason: "merged", actor: "host" });
    const open = h.tasks.get("open");
    if (!open) throw new Error("the task is gone");
    expect(await reader.holding([sort, open], "^v[0-9]")).toBeUndefined();
    expect(await reader.holding([sort], "^v[0-9]")).toEqual({
      repoId: "notes",
      project: "notes",
      tag: "v1.0.0",
    });
  });

  // Review of the plan's Part 1: a slow expression over remote tag names must not hold the app.
  it("stops an expression that runs too long over the tag names and fails that look", async () => {
    const h = shop();
    h.merge("fix", "Fix the negative reading");
    h.tag(`${"a".repeat(40)}!`);
    const fix = h.tasks.get("fix");
    if (!fix) throw new Error("the task is gone");
    // A timer due well inside the limit runs while the expression is still matching.
    const started = performance.now();
    let ticked: number | undefined;
    setTimeout(() => {
      ticked = performance.now() - started;
    }, 100);
    await expect(h.supervisor.inPlaceWork.tagWaits.holding([fix], "^(a+)+$")).rejects.toThrow(
      /timed out/,
    );
    expect(ticked).toBeDefined();
    expect(ticked).toBeLessThan(900);
  });

  // Plan: "A part closed with nothing merged adds nothing"; a wait with nothing merged never fires.
  it("never fires for work that closed with nothing merged", async () => {
    const h = shop();
    seedTask(h.tasks, {
      id: "look",
      title: "Look into the reading",
      status: "queued",
      repoId: "shop",
    });
    h.tasks.close("look", { status: "done", reason: "finished", actor: "host" });
    h.wait({ tasks: "look" });
    await h.look();
    h.tag("v0.8.14-alpha.88");
    expect(await h.look()).toEqual([]);
  });
});

describe("a tag-moment side-effect task (INF-7716 Part 1)", () => {
  // Plan: "A side-effect task's moment release becomes tag with the same optional expression."
  it("stays unstarted, saying it waits for a tag, until the watcher sees a matching tag hold its waits", async () => {
    const h = shop();
    h.merge("fix", "Fix the negative reading");
    seedTask(h.tasks, {
      id: "tell-item",
      title: "Tell the issue how the fix ended",
      status: "queued",
      startPolicy: "when-ready",
      repoId: "shop",
      blockedBy: ["fix"],
      shape: {
        kind: "unclear",
        side_effect: true,
        side_effect_moment: "tag",
        side_effect_tag: "^v[0-9]",
      },
    });
    const status = () => h.tasks.get("tell-item")?.status;
    const waitLine = () => {
      const record = h.tasks.get("tell-item");
      if (!record) throw new Error("the side-effect task is gone");
      const graph = h.tasks.graph;
      return (
        queueWaitOf(
          record,
          graph.blockers(record.id),
          graph.linksTo(record.id),
          [],
          false,
          graph.awaitingTag(record),
        )?.line ?? ""
      );
    };

    await h.supervisor.inPlaceWork.tagWaits.look();
    await h.supervisor.watch.sweepGates(Date.now());
    expect(status()).toBe("open");
    expect(waitLine()).toContain(m.taskQueueWaitTag({ tasks: h.tasks.get("fix")?.key ?? "" }));

    h.tag("phone-v0.24.0");
    await h.supervisor.inPlaceWork.tagWaits.look();
    await h.supervisor.watch.sweepGates(Date.now());
    expect(status()).toBe("open");

    expect(await h.supervisor.starts.startQueuedNow("tell-item")).toContain("its moment is a tag");
    expect(status()).toBe("open");

    h.tag("v0.8.15-alpha.1");
    // The supervisor's own watchdog registrations on a manual clock: the tag
    // watcher looks every five minutes, and its look runs the ready sweep.
    let clock = Date.now();
    const ticker = new Ticker({ now: () => clock, timers: { repeat: () => 0, cancel: () => {} } });
    h.supervisor.watch.startWatchdog(ticker);
    for (let minute = 0; minute < 4; minute++) {
      clock += 60_000;
      ticker.tick();
    }
    expect(status()).toBe("open");
    clock += 60_000;
    ticker.tick();
    await vi.waitFor(() => expect(status()).toBe("active"));
    // INF-7716 Part 3: the reply cites "the first tag holding all of the work", so the brief names the tag found.
    await vi.waitFor(() =>
      expect(h.crewmate.promptCalls.join("\n")).toContain(
        "Its moment is a tag: Infinitary started this task once the tag v0.8.15-alpha.1, one of the project's tags whose name matches the regular expression ^v[0-9], held every merged wait",
      ),
    );
  });
});

describe("a tag-moment task's match (INF-7716 Part 1)", () => {
  // Plan: the task starts "once a matching tag holds every merged part"; a match read for
  // other inputs, or a wait with nothing merged, never lets it start.
  it("drops a match once its expression changes, and never starts with nothing merged", async () => {
    const h = shop();
    h.merge("fix", "Fix the negative reading");
    const sideEffect = (id: string, blockedBy: string[]) =>
      seedTask(h.tasks, {
        id,
        title: "Tell the issue how the fix ended",
        status: "queued",
        startPolicy: "on-request",
        repoId: "shop",
        blockedBy,
        shape: {
          kind: "unclear",
          side_effect: true,
          side_effect_moment: "tag",
          side_effect_tag: "^v[0-9]",
        },
      });
    sideEffect("tell-item", ["fix"]);
    sideEffect("tell-nothing", []);
    h.tag("v0.8.15-alpha.1");
    await h.supervisor.inPlaceWork.tagWaits.look();
    const startable = (id: string) => {
      const record = h.tasks.get(id);
      if (!record) throw new Error(`${id} is gone`);
      return h.tasks.graph.tagStartable(record);
    };
    expect(startable("tell-item")).toBe(true);
    expect(startable("tell-nothing")).toBe(false);
    expect(await h.supervisor.starts.startQueuedNow("tell-nothing")).toContain(
      "its moment is a tag",
    );

    // A start that reaches dispatch by another path, such as a timed start or a sign-in retry,
    // still checks the tag as the record stands then.
    await h.supervisor.starts.dispatchQueuedTask("tell-nothing");
    expect(h.tasks.get("tell-nothing")?.status).toBe("open");

    h.tasks.updateFields("tell-item", { momentTag: "^phone-v" }, "firstmate");
    expect(startable("tell-item")).toBe(false);
    await h.supervisor.starts.dispatchQueuedTask("tell-item");
    expect(h.tasks.get("tell-item")?.status).toBe("open");
    await h.supervisor.inPlaceWork.tagWaits.look();
    expect(startable("tell-item")).toBe(false);
  });

  // Plan: it starts once "every merged part" is in a matching tag, so a wait added after
  // the match holds it like any wait, even one added while its start is being prepared.
  it("holds a matched task on a wait added while its start is being prepared", async () => {
    let addWait = () => {};
    const h = shop({
      classify: async () => {
        addWait();
        return { kind: "unclear", source: "test", version: "test-1" };
      },
    });
    h.merge("fix", "Fix the negative reading");
    seedTask(h.tasks, {
      id: "tell-item",
      title: "Tell the issue how the fix ended",
      status: "queued",
      startPolicy: "on-request",
      repoId: "shop",
      blockedBy: ["fix"],
      shape: {
        kind: "unclear",
        side_effect: true,
        side_effect_moment: "tag",
        side_effect_tag: "^v[0-9]",
      },
    });
    seedTask(h.tasks, {
      id: "docs",
      title: "Write the meter page",
      status: "queued",
      startPolicy: "on-request",
      repoId: "shop",
    });
    h.tag("v0.8.15-alpha.1");
    await h.supervisor.inPlaceWork.tagWaits.look();
    const record = () => {
      const now = h.tasks.get("tell-item");
      if (!now) throw new Error("the side-effect task is gone");
      return now;
    };
    expect(h.tasks.graph.tagStartable(record())).toBe(true);

    addWait = () => h.tasks.graph.link("docs", "tell-item", "blocks", "firstmate");
    await h.supervisor.starts.dispatchQueuedTask("tell-item");
    expect(record().status).toBe("open");
    expect(h.tasks.graph.tagStartable(record())).toBe(false);
    expect(h.crewmate.promptCalls).toEqual([]);
  });

  // Plan: "A side-effect task's moment release becomes tag", whatever does its work.
  it("never runs a tag-moment program before its tag, through a timed start too", async () => {
    const h = shop();
    h.merge("fix", "Fix the negative reading");
    seedTask(h.tasks, {
      id: "tell-all",
      title: "Tell each issue how its fix ended",
      status: "queued",
      startPolicy: "on-request",
      repoId: "shop",
      blockedBy: ["fix"],
      shape: {
        kind: "unclear",
        side_effect: true,
        side_effect_moment: "tag",
        side_effect_tag: "^v[0-9]",
        program: { script: 'task({ title: "Tell the issue" });', bound: 1 },
      },
    });
    const run = vi
      .spyOn((h.supervisor as unknown as { programs: { run(id: string): void } }).programs, "run")
      .mockImplementation(() => {});
    await h.supervisor.starts.dispatchQueuedTask("tell-all");
    expect(run).not.toHaveBeenCalled();

    h.tag("v0.8.15-alpha.1");
    await h.supervisor.inPlaceWork.tagWaits.look();
    await h.supervisor.starts.dispatchQueuedTask("tell-all");
    expect(run).toHaveBeenCalledWith("tell-all");
  });
});

describe("tag waits read together (INF-7716 Part 1)", () => {
  // Review of the plan's Part 1: waits read in one look share the listing and fetch a tag once.
  it("fetches a new tag's commit once for every wait one look reads", async () => {
    const h = shop();
    h.merge("fix", "Fix the negative reading");
    for (const id of ["tell-item", "tell-chat"])
      seedTask(h.tasks, {
        id,
        title: "Tell how the fix ended",
        status: "queued",
        startPolicy: "on-request",
        repoId: "shop",
        blockedBy: ["fix"],
        shape: { kind: "unclear", side_effect: true, side_effect_moment: "tag" },
      });
    h.tag("v0.8.15-alpha.1");
    vi.mocked(fetchTagCommits).mockClear();
    await h.supervisor.inPlaceWork.tagWaits.look();
    expect(vi.mocked(fetchTagCommits)).toHaveBeenCalledTimes(1);
    const record = h.tasks.get("tell-chat");
    expect(record && h.tasks.graph.tagStartable(record)).toBe(true);
  });
});
