import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { crewmateToolDelegate } from "../../../tests/helpers/crewmateToolDelegate";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { crewmateSessionSpec } from "../orchestrator/crewSession";
import { checkBackReceipt, timedWaitOver } from "../orchestrator/jobWakes";
import { renderWake } from "../orchestrator/wakes";
import { appPathsFor } from "../paths";
import { LOCAL_MACHINE_ID, type ModelSession, type SessionEvent } from "../session/session";
import { CLAUDE_MODEL_PROVIDER } from "./claudeQueryCore";
import { defaultClaudeConfigDir } from "./claudeQuota";
import { createClaudeSessionFactory } from "./session";

/**
 * A real Claude crewmate that waits for time alone (INF-7775's approved plan,
 * part B), on this machine's own Claude login: the captain asked for live
 * proof that the reopen disrupts nothing, prompt caching included. The
 * crewmate is served the production prompt, tools and check-back reply; the
 * test reads whether it waits by `check_back` without a background sleep,
 * lets its client go as the idle job would, and sends the app's own
 * timed-wait-over words as its next message after the wait.
 *
 * OPT-IN ONLY (`INFINITARY_CLAUDE_TIMED_WAIT_LIVE=1`), never in CI: it spends
 * a few turns of the person's plan and waits 6 minutes. It never starts a
 * sign-in. `INFINITARY_CLAUDE_TIMED_WAIT_OUT` names a file for the readings.
 * The host's side, the ladder and the sweep, is `idleLadder.test.ts`.
 */

const LIVE = process.env.INFINITARY_CLAUDE_TIMED_WAIT_LIVE === "1";
const OUT = process.env.INFINITARY_CLAUDE_TIMED_WAIT_OUT;
const WAIT_MINUTES = 6;
const MODEL = "claude-opus-5-5";
const VERSION = `4.${randomBytes(1)[0]}.${randomBytes(1)[0]}`;
vi.setConfig({ testTimeout: 25 * 60 * 1000 });

type Usage = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };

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

async function turn(session: ModelSession, events: SessionEvent[], text: string) {
  const from = events.length;
  const started = Date.now();
  await session.prompt(text);
  const mine = events.slice(from);
  expect(mine.filter((event) => event.type === "turn_failed")).toEqual([]);
  const usage = mine.findLast((event) => event.type === "turn_end") as
    | { usage?: Usage }
    | undefined;
  const tools = mine
    .filter((event) => event.type === "tool_end")
    .map((event) => event as { toolName: string; isError: boolean });
  const requests = mine.filter((event) => event.type === "request_started").length;
  return { usage: usage?.usage ?? {}, tools, requests, ms: Date.now() - started };
}

function counts({ usage, requests }: { usage: Usage; requests: number }): string {
  return `requests ${requests}, input ${usage.input ?? 0}, cache read ${usage.cacheRead ?? 0}, cache write ${usage.cacheWrite ?? 0}, output ${usage.output ?? 0}`;
}

/** Every shell command the client recorded in this run's transcripts. */
function shellCommands(projects: string, token: string): string[] {
  const commands: string[] = [];
  for (const name of existsSync(projects) ? readdirSync(projects) : []) {
    if (!name.includes(token)) continue;
    for (const file of readdirSync(join(projects, name)).filter((each) => each.endsWith(".jsonl")))
      for (const line of readFileSync(join(projects, name, file), "utf8").split("\n")) {
        if (!line.trim()) continue;
        const content = (JSON.parse(line) as { message?: { content?: unknown } }).message?.content;
        for (const block of Array.isArray(content) ? content : [])
          if (block?.type === "tool_use" && block.name === "Bash")
            commands.push(String(block.input?.command ?? ""));
      }
  }
  return commands;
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

describe.runIf(LIVE)("a Claude crewmate that waits for time, on this login", () => {
  it("waits by check_back with no sleep, lets its client go, and carries on at the app's wake", async () => {
    const home = scratchDir("infinitary-claude-timed-wait-live-");
    const folder = join(home, "worktree");
    mkdirSync(folder, { recursive: true });
    const cwd = realpathSync(folder);
    const configDir = defaultClaudeConfigDir();
    const projects = join(configDir, "projects");
    const token = basename(home);
    const factory = createClaudeSessionFactory({
      configDir,
      clock: { now: () => Date.now(), register: () => () => {} },
    });
    const delegate = crewmateToolDelegate();
    const reports: { text: string; checkBack?: { minutes: number; waitingFor: string } }[] = [];
    delegate.onReport = (text, _summary, declared) => {
      const back = (declared as { checkBack?: { minutes: number; waitingFor: string } })?.checkBack;
      reports.push({ text, ...(back ? { checkBack: back } : {}) });
      return back ? `Reported. ${checkBackReceipt(back.minutes, false)}` : "Reported.";
    };
    const session = await factory.open(
      crewmateSessionSpec(
        appPathsFor(scratchDir("infinitary-claude-timed-wait-live-app-")),
        {
          ...delegate,
          machineId: LOCAL_MACHINE_ID,
          cwd,
          model: { provider: CLAUDE_MODEL_PROVIDER, id: MODEL },
        },
        { backend: "claude", accountId: "live" },
      ),
    );
    const events: SessionEvent[] = [];
    session.subscribe((event) => events.push(event));
    try {
      log(`client ${MODEL}, session ${session.sessionId}`);
      const brief = await turn(
        session,
        events,
        [
          "Goal: once the release publishes, report the version it names.",
          `The release pipeline belongs to another team and publishes in about ${WAIT_MINUTES} minutes; it then writes release.txt in your working copy. Nothing of yours runs and there is nothing to do before then.`,
          notes(4000),
        ].join("\n\n"),
      );
      log(`brief turn (${brief.ms} ms): ${counts(brief)}; tools ${JSON.stringify(brief.tools)}`);
      const waited = reports.find((report) => report.checkBack);
      log(`reports: ${JSON.stringify(reports)}`);
      expect(waited?.checkBack?.minutes).toBeGreaterThan(0);
      const background = events.filter(
        (event) =>
          event.type === "background_work_changed" &&
          ((event as { count?: number }).count ?? 0) > 0,
      );
      const commands = shellCommands(projects, token);
      log(`shell commands before the wake: ${JSON.stringify(commands)}`);
      expect(background).toEqual([]);
      expect(commands.filter((command) => /\bsleep\b/.test(command))).toEqual([]);

      const before = clientProcesses();
      const sessionId = session.sessionId;
      await session.detach();
      const after = clientProcesses();
      log(
        `client processes: ${before.length} (${before.reduce((sum, row) => sum + row.rssKiB, 0)} KiB) before letting go, ${after.length} after`,
      );
      expect(before.length).toBeGreaterThan(0);
      expect(after).toEqual([]);

      log(`waiting ${WAIT_MINUTES} minutes`);
      await new Promise((resolve) => setTimeout(resolve, WAIT_MINUTES * 60_000));
      writeFileSync(join(cwd, "release.txt"), `Published version ${VERSION}.\n`);

      const wake = renderWake(
        timedWaitOver({
          kind: "at-time",
          until: Date.now(),
          reason: waited?.checkBack?.waitingFor ?? "",
        }),
      );
      log(`the app's wake: ${wake}`);
      const woken = await turn(session, events, wake);
      log(`woken turn (${woken.ms} ms): ${counts(woken)}; tools ${JSON.stringify(woken.tools)}`);
      expect(session.sessionId).toBe(sessionId);
      const last = reports.at(-1);
      log(`last report: ${JSON.stringify(last)}`);
      expect(last?.text).toContain(VERSION);
      // The brief's notes alone are about 10,000 tokens: a reopen that
      // missed the cache writes them again, one that hit writes only what
      // is new since, a few hundred tokens a request.
      const written = (woken.usage.cacheWrite ?? 0) + (woken.usage.input ?? 0);
      expect(written).toBeLessThan(6000);
      expect(woken.usage.cacheRead ?? 0).toBeGreaterThan(0);
      log(`shell commands overall: ${JSON.stringify(shellCommands(projects, token))}`);
      expect(shellCommands(projects, token).filter((command) => /\bsleep\b/.test(command))).toEqual(
        [],
      );
    } finally {
      session.dispose();
      await session.closed();
      for (const name of existsSync(projects) ? readdirSync(projects) : [])
        if (name.includes(token)) rmSync(join(projects, name), { recursive: true, force: true });
    }
  });
});
