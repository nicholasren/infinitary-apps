import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { TAG_LOOK_MINUTES } from "@shared/tagExpression";
import type { TaskRecord } from "../storage/taskRecords";
import { TaskGraph } from "../tasks/taskGraph";
import { TaskService } from "../tasks/taskService";
import {
  fetchTagCommits,
  heldCommitTimes,
  holds,
  type ProjectTag,
  projectTags,
} from "../workspace/projectTags";
import type { CrewSupervisorOptions } from "./crewSupervisorOptions";

export const TAG_LOOK_MS = TAG_LOOK_MINUTES * 60 * 1000;

/** The tag that first holds a wait's merged work, and its project. */
export type TagHolding = { repoId: string; project: string; tag: string };

/**
 * How long one expression may take over a project's tag names. An expression
 * is the person's or an agent's and runs on a thread of its own, so a slow
 * one never holds the host; past this the thread is stopped and the look
 * fails, to be tried at the next one.
 */
const MATCH_MS = 1000;

// i18n-exempt: code the matching thread runs
const MATCHER = `const { parentPort, workerData } = require("node:worker_threads");
const pattern = new RegExp(workerData.expression);
parentPort.postMessage(workerData.names.filter((name) => pattern.test(name)));`;

/** The names of `tags` that `expression` matches, on a thread of its own with a time limit. */
function matching(tags: readonly ProjectTag[], expression: string): Promise<Set<string>> {
  const names = tags.map((tag) => tag.name);
  if (!expression || names.length === 0) return Promise.resolve(new Set(names));
  return new Promise((resolve, reject) => {
    const worker = new Worker(MATCHER, { eval: true, workerData: { names, expression } });
    const done = () => {
      clearTimeout(timer);
      void worker.terminate();
    };
    const timer = setTimeout(() => {
      done();
      reject(new Error(`The tag expression "${expression}" timed out after ${MATCH_MS} ms.`));
    }, MATCH_MS);
    worker.once("message", (matched: unknown) => {
      done();
      resolve(new Set(Array.isArray(matched) ? matched.map(String) : []));
    });
    worker.once("error", (caught) => {
      done();
      reject(caught);
    });
  });
}

/** What the tag waits reach of the supervisor beyond its options. */
export type TagWaitsHost = {
  now(): number;
  /** Start every queued task whose wait ended (`IdleLadder`'s ready sweep). */
  sweepGates(at: number): Promise<void>;
};

/**
 * The host's tag waits (docs/task-record.md, "A tag wait"; INF-7716's plan,
 * Part 1): a `tasks/task_tagged` rule or a tag-moment side-effect task waits
 * until one tag, optionally only one whose name matches a regular
 * expression, holds the merge commit of every merged part of the work it
 * names. The host answers that itself with git in the project's folder: it
 * lists origin's tags, fetches the commits of tags the folder lacks and
 * tests ancestry. It keeps no memory of tags it has seen, so every look
 * works the answer out again and a tag that came while the app was closed
 * is found at the first look.
 */
export class TagWaits {
  private looking = false;
  /**
   * Each folder's tag listing while it is being read, which every wait read
   * meanwhile shares: the waits of one look, and the rules one tick looks
   * at. It is dropped once read, so the next look lists the tags again.
   */
  private readonly listings = new Map<string, Promise<ProjectTag[]>>();

  constructor(
    private readonly options: Pick<CrewSupervisorOptions, "tasks" | "repos" | "workspace">,
    private readonly host: TagWaitsHost,
  ) {}

  /**
   * The tag that first holds every merged part of the named tasks, matching
   * `expression` when one is given. Undefined while a named task is open,
   * while some merged part is in no such tag yet, for work with nothing
   * merged, and for work merged in more than one project, since one tag
   * belongs to one project and can never hold it all.
   */
  async holding(
    named: readonly TaskRecord[],
    expression?: string,
  ): Promise<TagHolding | undefined> {
    if (named.length === 0 || named.some((task) => !TaskService.isClosed(task))) return undefined;
    const merged = named.flatMap((task) => this.options.tasks.graph.mergedWork(task));
    return this.holdingMerged(merged, expression);
  }

  private async holdingMerged(
    merged: readonly TaskRecord[],
    expression?: string,
  ): Promise<TagHolding | undefined> {
    const repoId = merged[0]?.repoId;
    const commits = new Set<string>();
    for (const task of merged) {
      const commit = task.delivery?.mergedSha;
      // A merge the record names no commit for can never be found in a tag.
      if (!repoId || task.repoId !== repoId || !commit) return undefined;
      commits.add(commit);
    }
    const repo = repoId ? this.options.repos.get(repoId) : undefined;
    if (!repoId || !repo || !existsSync(repo.path)) return undefined;
    const tag = await this.firstTag(repo.path, [...commits], expression?.trim() ?? "");
    return tag ? { repoId, project: repo.name, tag } : undefined;
  }

  /** The folder's tags, listed once for the waits read at the same time. */
  private listing(folder: string): Promise<ProjectTag[]> {
    const reading = this.listings.get(folder);
    if (reading) return reading;
    const tags = projectTags(folder).finally(() => this.listings.delete(folder));
    this.listings.set(folder, tags);
    return tags;
  }

  /**
   * The earliest tag, by its commit's time, whose name matches and whose
   * history holds every commit of `commits`.
   */
  private async firstTag(
    folder: string,
    commits: readonly string[],
    expression: string,
  ): Promise<string | undefined> {
    const listed = await this.listing(folder);
    const names = await matching(listed, expression);
    const tags = listed.filter((tag) => names.has(tag.name));
    if (tags.length === 0) return undefined;
    const all = [...commits, ...tags.map((tag) => tag.commit)];
    let times = await heldCommitTimes(folder, all);
    const unfetched = tags.filter((tag) => !times.has(tag.commit));
    if (unfetched.length) {
      // Read again inside the folder's fetch turn: a wait read at the same time may have fetched them.
      await this.options.workspace.oneFetchAtATime(folder, async () => {
        const held = await heldCommitTimes(
          folder,
          unfetched.map((tag) => tag.commit),
        );
        const missing = unfetched.filter((tag) => !held.has(tag.commit)).map((tag) => tag.name);
        if (missing.length) await fetchTagCommits(folder, missing);
      });
      times = await heldCommitTimes(folder, all);
    }
    // A merge commit the folder still lacks is in no tag it holds.
    if (commits.some((commit) => !times.has(commit))) return undefined;
    const present = tags
      .filter((tag) => times.has(tag.commit))
      .sort(
        (a, b) =>
          (times.get(a.commit) ?? 0) - (times.get(b.commit) ?? 0) || a.name.localeCompare(b.name),
      );
    found: for (const tag of present) {
      for (const commit of commits) if (!(await holds(folder, commit, tag.commit))) continue found;
      return tag.name;
    }
    return undefined;
  }

  /**
   * One look, every `TAG_LOOK_MS` on the host's tick, over the open
   * tag-moment side-effect tasks whose waits all finished: each one whose
   * merged work a matching tag now holds is marked so in the graph, which
   * then lets the ready sweep start it. Only those tasks' projects are read.
   */
  async look(): Promise<void> {
    if (this.looking) return;
    this.looking = true;
    try {
      const graph = this.options.tasks.graph;
      const waiting = this.options.tasks
        .listOpen()
        .filter(
          (record) =>
            TaskGraph.startsAtTag(record) &&
            graph.blockers(record.id).every((wait) => TaskService.blockerCleared(wait)),
        );
      const answers = await Promise.all(
        waiting.map(async (record) => {
          const merged = graph.mergedWaits(record);
          const expression = record.shape?.side_effect_tag;
          // Read before the git reads, so the graph can tell a changed wait from the one read.
          const inputs = TaskGraph.tagInputs(expression, merged);
          const holding = await this.holdingMerged(merged, expression).catch((caught) => {
            console.warn(
              `[crew] the tags for ${record.key || record.id} could not be read:`,
              caught,
            );
            return undefined;
          });
          return holding ? ([record.id, { inputs, tag: holding.tag }] as const) : undefined;
        }),
      );
      const tagged = new Map(answers.filter((answer) => answer !== undefined));
      graph.holdTagged(tagged);
      if (tagged.size > 0) await this.host.sweepGates(this.host.now());
    } finally {
      this.looking = false;
    }
  }
}
