import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { fakeCrewmate, intentOf, setup } from "../../../tests/helpers/crewHarness";
import { Ticker } from "../orchestrator/ticker";
import type { ModelSession, SessionEvent, SessionSpec } from "../session/session";
import { CLAUDE_MODEL_PROVIDER } from "./claudeQueryCore";
import { defaultClaudeConfigDir } from "./claudeQuota";
import { createClaudeSessionFactory } from "./session";

/**
 * A real Claude crewmate that waits for time alone (INF-7775's approved plan,
 * part B), on this machine's own Claude login: the captain asked for live
 * proof that the reopen disrupts nothing, prompt caching included. A real
 * CrewSupervisor commissions the task and serves the production prompt,
 * tools and report intake; the watchdog's own jobs, ticked on the real
 * clock, let the waiting client go (part A) and end the check-back with the
 * gate sweep's one steer. The test reads whether the crewmate waited by
 * `check_back` without a background sleep, and whether the first request
 * after the reopen read the conversation from the cache.
 *
 * OPT-IN ONLY (`INFINITARY_CLAUDE_TIMED_WAIT_LIVE=1`), never in CI: it spends
 * a few turns of the person's plan and waits several minutes. It never
 * starts a sign-in. `INFINITARY_CLAUDE_TIMED_WAIT_OUT` names a file for the
 * readings. Stand-ins: the workspace (a plain folder), the routing (this
 * model) and the first mate (its wakes are only kept).
 */

const LIVE = process.env.INFINITARY_CLAUDE_TIMED_WAIT_LIVE === "1";
const OUT = process.env.INFINITARY_CLAUDE_TIMED_WAIT_OUT;
const PUBLISH_MINUTES = 6;
/** Past this the crewmate did not take the brief's "about 6 minutes" as its wait. */
const LONGEST_WAIT_MINUTES = 15;
const TICK_MS = 15_000;
const MODEL = "claude-opus-5-5";
const VERSION = `4.${randomBytes(1)[0]}.${randomBytes(1)[0]}`;
vi.setConfig({ testTimeout: 30 * 60 * 1000 });

function log(line: string): void {
  console.log(`[live] ${line}`);
  if (OUT) writeFileSync(OUT, `${line}\n`, { flag: "a" });
}

/** The Claude client processes this test process started, with their resident memory. */
function clientProcesses(): { pid: number; rssKiB: number }[] {
  const rows = execFileSync("ps", ["-axo", "pid=,ppid=,rss=,comm="], { encoding: "utf8" })
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((cells) => cells.length >= 4)
    .map(([pid, ppid, rss, ...comm]) => ({
      pid: Number(pid),
      ppid: Number(ppid),
      rssKiB: Number(rss),
      comm: comm.join(" "),
    }));
  const mine = new Set([process.pid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const row of rows)
      if (mine.has(row.ppid) && !mine.has(row.pid)) {
        mine.add(row.pid);
        grew = true;
      }
  }
  return rows
    .filter((row) => mine.has(row.pid) && row.pid !== process.pid && /claude/i.test(row.comm))
    .map(({ pid, rssKiB }) => ({ pid, rssKiB }));
}

type Entry = { type?: string; timestamp?: string; message?: Record<string, unknown> };

/** The client's transcript lines for this run, from the folders whose name carries `token`. */
function transcript(projects: string, token: string): Entry[] {
  const entries: Entry[] = [];
  for (const name of existsSync(projects) ? readdirSync(projects) : []) {
    if (!name.includes(token)) continue;
    for (const file of readdirSync(join(projects, name)).filter((each) => each.endsWith(".jsonl")))
      for (const line of readFileSync(join(projects, name, file), "utf8").split("\n"))
        if (line.trim()) entries.push(JSON.parse(line) as Entry);
  }
  return entries;
}

function shellCommands(entries: Entry[]): string[] {
  return entries.flatMap((entry) => {
    const content = entry.message?.content;
    return (Array.isArray(content) ? content : [])
      .filter((block) => block?.type === "tool_use" && block.name === "Bash")
      .map((block) => String(block.input?.command ?? ""));
  });
}

/** What each report the crewmate sent carried. */
function reportsIn(entries: Entry[]): string[] {
  return entries.flatMap((entry) => {
    const content = entry.message?.content;
    return (Array.isArray(content) ? content : [])
      .filter((block) => block?.type === "tool_use" && String(block.name).endsWith("report"))
      .map((block) => JSON.stringify(block.input));
  });
}

type RequestUsage = { at: number; input: number; cacheWrite: number; cacheRead: number };

/**
 * Each model request's usage, one row a request: the client writes a line a
 * content block, every line of one reply carrying that reply's usage.
 */
function requests(entries: Entry[]): RequestUsage[] {
  const byId = new Map<string, RequestUsage>();
  for (const entry of entries) {
    const message = entry.message as
      | { id?: string; usage?: Record<string, number | undefined> }
      | undefined;
    if (entry.type !== "assistant" || !message?.id || !message.usage) continue;
    const usage = message.usage;
    byId.set(message.id, {
      at: Date.parse(entry.timestamp ?? "") || 0,
      input: usage.input_tokens ?? 0,
      cacheWrite: usage.cache_creation_input_tokens ?? 0,
      cacheRead: usage.cache_read_input_tokens ?? 0,
    });
  }
  return [...byId.values()].sort((a, b) => a.at - b.at);
}

/**
 * Release notes the brief carries, never sent before (a fresh tag): they make
 * the conversation's own history large enough that a reopened request which
 * missed the cache would have to write them again.
 */
function notes(words: number): string {
  const vocabulary = ["amber", "basin", "cedar", "delta", "ember", "fjord", "grove", "harbor"];
  const tag = randomBytes(8).toString("hex");
  const body = Array.from({ length: words }, (_, i) => vocabulary[(i * 5 + (i >> 3)) % 8]);
  return `Release log ${tag}, background only: ${body.join(" ")}`;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.runIf(LIVE)("a Claude crewmate that waits for time, on this login", () => {
  it("waits by check_back with no sleep, its client lets go, and the sweep's steer carries it on from the cache", async () => {
    const configDir = defaultClaudeConfigDir();
    const projects = join(configDir, "projects");
    const factory = createClaudeSessionFactory({
      configDir,
      clock: { now: () => Date.now(), register: () => () => {} },
    });
    const events: SessionEvent[] = [];
    let cwd = "";
    let session: ModelSession | undefined;
    const open = async (spec: SessionSpec): Promise<ModelSession> => {
      mkdirSync(spec.cwd, { recursive: true });
      cwd = spec.cwd;
      session = await factory.open({
        ...spec,
        model: { provider: CLAUDE_MODEL_PROVIDER, id: MODEL },
      });
      session.subscribe((event) => events.push(event));
      return session;
    };
    const harness = setup(fakeCrewmate(), {
      now: () => Date.now(),
      open,
      alsoServes: ["claude"],
      bind: async (accountId) => ({ backend: "claude", accountId: accountId ?? "live" }),
    });
    const { supervisor, tasks } = harness;
    const ticker = new Ticker({
      now: () => Date.now(),
      timers: { repeat: () => 0, cancel: () => {} },
    });
    // The project folder's name is the working copy's path, which carries the scratch root's name.
    const token = () => cwd.split("/").find((part) => part.startsWith("infinitary-crew-")) ?? "\0";
    try {
      const { taskId } = await supervisor.intake.commission({
        title: "Report the published version",
        intent: intentOf(
          [
            "Once the release publishes, report the version it names.",
            `The release pipeline belongs to another team and publishes in about ${PUBLISH_MINUTES} minutes; it then writes release.txt in your working copy. Nothing of yours runs and there is nothing to do before then.`,
            notes(4000),
          ].join("\n\n"),
        ),
      });
      const briefed = Date.now();
      for (; !events.some((event) => event.type === "turn_end"); ) await pause(1000);
      await pause(2000);
      const back = tasks.get(taskId)?.delivery?.checkBack;
      log(`client ${MODEL}, task ${taskId}, session ${session?.sessionId}`);
      log(`check-back: ${JSON.stringify(back)}; gate ${JSON.stringify(tasks.get(taskId)?.gate)}`);
      expect(back).toBeDefined();
      const waitMinutes = ((back?.until ?? 0) - (back?.at ?? 0)) / 60_000;
      expect(waitMinutes).toBeGreaterThan(5);
      expect(waitMinutes).toBeLessThanOrEqual(LONGEST_WAIT_MINUTES);
      expect(
        events.filter(
          (event) =>
            event.type === "background_work_changed" &&
            ((event as { count?: number }).count ?? 0) > 0,
        ),
      ).toEqual([]);
      const before = clientProcesses();
      log(
        `client processes after the brief: ${before.length} (${before.reduce((sum, row) => sum + row.rssKiB, 0)} KiB)`,
      );
      expect(before.length).toBeGreaterThan(0);

      supervisor.watch.startWatchdog(ticker);
      const sessionId = session?.sessionId;
      let letGoAt = 0;
      let wokenAt = 0;
      let published = false;
      for (
        const deadline = briefed + (LONGEST_WAIT_MINUTES + 5) * 60_000;
        Date.now() < deadline;
      ) {
        await pause(TICK_MS);
        if (!published && Date.now() - briefed >= PUBLISH_MINUTES * 60_000) {
          writeFileSync(join(cwd, "release.txt"), `Published version ${VERSION}.\n`);
          published = true;
          log(`published at ${Math.round((Date.now() - briefed) / 1000)} s`);
        }
        const prompts = events.length;
        ticker.tick();
        await pause(500);
        if (!letGoAt && clientProcesses().length === 0) {
          letGoAt = Date.now();
          log(`client let go at ${Math.round((letGoAt - briefed) / 1000)} s`);
        }
        if (!wokenAt && events.slice(prompts).some((event) => event.type === "request_started")) {
          wokenAt = Date.now();
          log(
            `the sweep's steer reopened the session at ${Math.round((wokenAt - briefed) / 1000)} s`,
          );
        }
        const said = reportsIn(transcript(projects, token()));
        if (
          wokenAt &&
          events.at(-1)?.type === "turn_end" &&
          said.some((input) => input.includes(VERSION))
        )
          break;
      }
      supervisor.watch.stopWatchdog();
      const entries = transcript(projects, token());
      const reports = reportsIn(entries);
      log(`reports: ${JSON.stringify(reports)}`);
      log(`shell commands: ${JSON.stringify(shellCommands(entries))}`);
      expect(letGoAt).toBeGreaterThan(0);
      expect(wokenAt).toBeGreaterThan(letGoAt);
      expect(session?.sessionId).toBe(sessionId);
      expect(reports.some((input) => input.includes(VERSION))).toBe(true);
      expect(shellCommands(entries).filter((command) => /\bsleep\b/.test(command))).toEqual([]);

      const rows = requests(entries);
      const lastBefore = rows.filter((row) => row.at < letGoAt).at(-1);
      const firstAfter = rows.find((row) => row.at >= wokenAt - TICK_MS);
      log(`requests: ${JSON.stringify(rows)}`);
      const context = lastBefore
        ? lastBefore.input + lastBefore.cacheWrite + lastBefore.cacheRead
        : 0;
      log(
        `last request before letting go: context ${context}; first after the reopen: read ${firstAfter?.cacheRead}, written ${firstAfter?.cacheWrite}, uncached ${firstAfter?.input}; ratio ${((firstAfter?.cacheRead ?? 0) / context).toFixed(3)}`,
      );
      expect(context).toBeGreaterThan(8000);
      expect((firstAfter?.cacheRead ?? 0) / context).toBeGreaterThanOrEqual(0.95);
    } finally {
      supervisor.watch.stopWatchdog();
      session?.dispose();
      await session?.closed();
      for (const name of existsSync(projects) ? readdirSync(projects) : [])
        if (cwd && name.includes(token()))
          rmSync(join(projects, name), { recursive: true, force: true });
    }
  });
});
