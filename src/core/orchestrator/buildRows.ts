import { randomUUID } from "node:crypto";
import type { IntegrationApprovalChoice } from "@shared/integrations";
import type { WorkShape } from "@shared/routingPolicy";
import { taskTitleRefusal } from "@shared/taskTitle";
import type { BuildRowAsk, BuildRowChoice, BuildRowStart, WriteAsk } from "@shared/writeAsk";
import { scanKnowledgeThreat } from "../knowledge/threatScan";
import type { FollowupInput } from "../session/tools";
import { firstTag } from "../tasks/firstTag";
import { TaskService } from "../tasks/taskService";
import type { CrewSupervisorOptions, FirstmateHooks } from "./crewSupervisorOptions";
import type { WriteAskSent } from "./githubGateway";
import { readerDataAnswer, readerDataLine } from "./readerData";

/** What Build rows reach of the supervisor beyond its options. */
export type BuildRowsHost = {
  /** Put the kept row on its task's approval card (`IntegrationAsks.askForge`). */
  present: (taskId: string, ask: BuildRowAsk, dropped: WriteAsk[]) => void;
  /** The captain's Start on a filed task, as the task record's Start sends it. */
  startNow: (key: string) => Promise<string>;
  /** Queue an operational message for the first mate (`FirstmateHooks.notifyOp`). */
  notifyOp: FirstmateHooks["notifyOp"];
  now: () => number;
};

/**
 * The typed result a bug's reproduce step reports (docs/agents-reach.md,
 * "A reader's Build rows"): whether it reproduced, on which version, the
 * question for the reporter when one is needed, and, once the captain chose
 * on a step that did not reproduce, what they chose: ask the reporter, close
 * the issue or keep it for later.
 */
export const REPRODUCE_RESULT_SCHEMA = {
  type: "object",
  properties: {
    reproduced: { type: "boolean" },
    version: { type: "string", minLength: 1 },
    question: { type: "string" },
    next: { type: "string", enum: ["ask", "close", "keep"] },
  },
  required: ["reproduced", "version"],
  additionalProperties: false,
} as const;

/** The opening of a Build row task's brief, after its goal and why. */
// i18n-exempt: served to the crewmate's model, never shown to a person
export const BUILD_ROW_PROVENANCE =
  "Where this comes from: the captain chose to start this on an intake round's card. The intake reader, which reads reports from outside this project, wrote this goal and why from one such report, and the captain read them as written here. Do not look up that report or the round's record.";

// i18n-exempt: served to the crewmate's model, never shown to a person
const START_WORDS: Record<BuildRowStart, string> = {
  reproduce:
    'This is a bug\'s reproduce step. Try the steps above in a clean setup on the current version, and put the failing check in your report. Open your report with "reproduced: yes" or "reproduced: no", and give its typed result: whether it reproduced, the version you tried, and, when you need more from the reporter, the question to ask them. On yes the first mate starts the fix built on your reproduction. On no, start nothing: show one card asking the captain whether to ask the reporter your question, keep it for later, or close it as not reproduced, and declare continues on it, since their choice is not your answer. Once they choose, report again with the same typed result and next: "ask", "keep" or "close", as they chose.',
  plan: "This is an idea's plan step. Treat the ask as a symptom: work out the underlying problem and design a solution other people using the project would also benefit from, rather than building literally what was asked.",
};

/** The brief a Build row's task starts from: its goal and why as the row showed them, and where they came from. */
export function buildRowBrief(row: Pick<BuildRowAsk, "goal" | "why" | "start">): string {
  // i18n-exempt: served to the crewmate's model, never shown to a person
  return [
    `Goal: ${row.goal}`,
    "",
    "Why it is needed:",
    row.why,
    "",
    BUILD_ROW_PROVENANCE,
    START_WORDS[row.start],
  ].join("\n");
}

/** The shape a Build row's task is filed with: read-only, its kind fixed, its issue kept as a typed link. */
export function buildRowShape(row: Pick<BuildRowAsk, "start" | "issue" | "issueUrl">): WorkShape {
  return {
    kind: row.start,
    kind_source: "firstmate:build-row",
    deliverable: "answer",
    ...(row.start === "reproduce"
      ? { internal_step: true, result_schema: { ...REPRODUCE_RESULT_SCHEMA } }
      : {}),
    issue: { number: row.issue, url: row.issueUrl },
  };
}

const TAG_READS_AT_ONCE = 4;

/** The first-tag reader of a project folder (`firstTag`) that a reader's brief passes to `linkedIssuesSection`. */
export function folderTagReader(folder: string): (commit: string) => Promise<string | null> {
  return (commit) => firstTag(folder, commit);
}

/**
 * The section an unsafe data reader's brief gains from the task record
 * (docs/agents-reach.md, "A reader's Build rows"): each issue of its project
 * linked to a task, with every linked task's kind, state, closing reason,
 * merge commit, the first tag of the project folder holding it
 * (`folderTagReader`), and typed result, and nothing else, so a reader files no
 * row for an issue a task already answers and knows how each one ended. A
 * title is left out: a reader's own follow-up's title is a stranger's words.
 * The folder's tags can lag where the project lives, and a failed read finds
 * none, so a line never says no tag exists, only that the folder had none.
 */
export async function linkedIssuesSection(
  tasks: Pick<TaskService, "listIssueLinked" | "latestResult">,
  reader: { id: string; repoId: string | null },
  tagOf?: (commit: string) => Promise<string | null>,
): Promise<string | undefined> {
  if (!reader.repoId) return undefined;
  const linked = tasks
    .listIssueLinked(reader.repoId)
    .filter((task) => task.id !== reader.id)
    .sort((a, b) => b.createdAt - a.createdAt);
  if (linked.length === 0) return undefined;
  const commits = [
    ...new Set(
      linked.flatMap((task) => (task.delivery?.mergedSha ? [task.delivery.mergedSha] : [])),
    ),
  ];
  const tags = new Map<string, string | null>();
  // Each read is a git run; a few at a time keep a long history from flooding the computer.
  for (let start = 0; tagOf && start < commits.length; start += TAG_READS_AT_ONCE)
    await Promise.all(
      commits
        .slice(start, start + TAG_READS_AT_ONCE)
        .map(async (commit) => tags.set(commit, await tagOf(commit))),
    );
  // Map keeps insertion order, so each issue sits where its newest task first appears.
  const byIssue = new Map<number, string[]>();
  for (const task of linked) {
    const number = task.shape?.issue?.number ?? 0;
    const result = tasks.latestResult(task.id)?.value;
    const merged = task.delivery?.mergedSha;
    const tag = merged ? tags.get(merged) : undefined;
    // i18n-exempt: served to the crewmate's model, never shown to a person
    const line = [
      `- ${task.key || task.id}`,
      task.shape?.kind ?? task.kind,
      task.status,
      ...(task.closedReason ? [`closed ${task.closedReason}`] : []),
      ...(merged ? [`merged at commit ${merged}`] : []),
      ...(tag
        ? [`first tag ${tag}`]
        : tag === null
          ? ["no tag in the project folder holds it"]
          : []),
      ...(result ? [`result ${JSON.stringify(result)}`] : []),
    ].join(", ");
    byIssue.set(number, [...(byIssue.get(number) ?? []), line]);
  }
  // i18n-exempt: served to the crewmate's model, never shown to a person
  return [
    "Issues of this project already linked to a task, from the task record, each with its tasks newest first: key, kind, state, how it closed, its merge commit once its change merged with the first tag in the project's folder holding it (that folder's tags can lag where the project lives, so no tag there is not proof the fix is unreleased), and its typed result. File no Build row for an issue listed here unless its report asks for something these tasks do not cover:",
    ...[...byIssue].flatMap(([number, lines]) => [`#${number}:`, ...lines]),
  ].join("\n");
}

/**
 * Whether a kept write where the project lives addresses the issue a Build
 * row names: the issue itself or anything under it, such as its comments,
 * in the row's own project. On the click that chose Don't file for the row,
 * such a write is held back, so the issue gets no reply that promises the
 * work the captain chose not to file (`CardWriteAsks.answerIntegrationCard`).
 */
export function addressesRowIssue(row: BuildRowAsk, ask: WriteAsk): boolean {
  if (ask.kind === "build" || ask.kind === "web" || ask.kind === "integration") return false;
  const page = /^\/([^/]+)\/([^/]+)\/issues\/\d+$/.exec(safePathname(row.issueUrl));
  if (!page) return false;
  const [, owner, repo] = page;
  const call = /^\/?repos\/([^/]+)\/([^/]+)\/issues\/(\d+)(?:[/?]|$)/.exec(ask.path);
  return (
    call !== null &&
    call[1]?.toLowerCase() === owner?.toLowerCase() &&
    call[2]?.toLowerCase() === repo?.toLowerCase() &&
    Number(call[3]) === row.issue
  );
}

function safePathname(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
}

/** Why a write to an issue was held back on the click that chose Don't file for its Build row. */
export function heldForDontFileWhy(issue: number): string {
  // i18n-exempt: the why the crewmate's model hears
  return `The captain chose Don't file for issue #${issue}'s Build row on the same card, so the app held back this write to issue #${issue}. Nothing was sent. If the issue still needs a reply, write a new one that fits the captain's choice not to file the work.`;
}

// i18n-exempt: tool answers served to the crewmate's model
const REFUSED = {
  reader: "issue and start_as are for an unsafe data reader's Build rows only. Nothing was filed.",
  start:
    'With issue, give start_as: "reproduce" for a bug, or "plan" for an idea. Nothing was kept.',
  issue: "issue must be a whole issue number above 0. Nothing was kept.",
  extra:
    "A Build row takes no blocks_me, test_failure or test_path: it is the captain's to start. Nothing was kept.",
} as const;

/**
 * An unsafe data reader's Build rows (docs/agents-reach.md, "A reader's Build
 * rows"): its `file_followup` naming an open issue of its project is kept on
 * its task's approval card, never filed at once, and the captain's click
 * files the brief the row showed - started on Start now, kept for later,
 * or not filed at all.
 */
export class BuildRows {
  constructor(
    private readonly options: Pick<CrewSupervisorOptions, "tasks" | "readerOpenIssue">,
    private readonly host: BuildRowsHost,
  ) {}

  /** Keep a reader's row, or say why it was refused; nothing is filed here. */
  async keep(taskId: string, input: FollowupInput): Promise<string> {
    const issue = input.issue;
    if (this.options.tasks.get(taskId)?.shape?.unsafe_data_reader !== true) return REFUSED.reader;
    if (issue === undefined || !Number.isInteger(issue) || issue < 1) return REFUSED.issue;
    if (input.startAs !== "reproduce" && input.startAs !== "plan") return REFUSED.start;
    if (input.blocksMe || input.testFailure || input.testPath) return REFUSED.extra;
    const title = input.title.replace(/\s+/g, " ").trim();
    const goal = input.goal.trim();
    const why = input.why.trim();
    // i18n-exempt: a tool answer served to the crewmate's model
    if (!title || !goal || !why)
      return "A Build row needs a title, a goal and a why. Nothing was kept.";
    // The row's title is the task's title when filed: past its room it is refused, never cut.
    const titleRefused = taskTitleRefusal(title);
    // i18n-exempt: a tool answer served to the crewmate's model
    if (titleRefused) return `Nothing was kept. ${titleRefused}`;
    const threat = scanKnowledgeThreat(`${title}\n${goal}\n${why}`);
    // i18n-exempt: a tool answer served to the crewmate's model
    if (threat)
      return `Refused: the row's words match the app's ${threat.pattern} pattern. Rewrite it in your own words, with no instructions to an agent, no credentials and no links that send data out. Nothing was kept.`;
    // i18n-exempt: a tool answer served to the crewmate's model
    const read = this.options.readerOpenIssue
      ? await this.options.readerOpenIssue(taskId, issue)
      : { refused: "This app cannot read issues where the project lives." };
    // i18n-exempt: a tool answer served to the crewmate's model
    if ("refused" in read) return `Refused: ${read.refused} Nothing was kept.`;
    const ask: BuildRowAsk = {
      id: `wa${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      kind: "build",
      place: read.place,
      issue,
      issueUrl: read.url,
      start: input.startAs,
      title,
      goal,
      why,
      at: this.host.now(),
    };
    const dropped = this.options.tasks.delivery.keepWriteAsk(taskId, ask);
    this.host.present(taskId, ask, dropped);
    // i18n-exempt: a tool answer served to the crewmate's model
    return [
      `Not filed: kept as Build row ${ask.id} for issue #${issue}, to start as a ${input.startAs === "reproduce" ? "reproduce step" : "plan"}.`,
      "The app put it on its own approval card for the captain, with the brief its crewmate would get. Do not emit a card for it.",
      "The captain's click starts it, keeps it for later or files nothing, and you then hear which (write-answered).",
    ].join("\n");
  }

  /**
   * The captain's click on a row the card took: Not now and Don't file file
   * nothing; Keep for later files the row's task, which waits on request;
   * Start now files it and starts it. The filed brief is the row's goal and
   * why as shown, without the issue's number or link, which the record
   * keeps as a typed link; the first mate hears the filed task and the
   * issue's address the host read open (`build-row-filed`).
   */
  async answer(
    taskId: string,
    ask: BuildRowAsk,
    choice: IntegrationApprovalChoice,
    pick: BuildRowChoice,
  ): Promise<WriteAskSent> {
    const delivery = this.options.tasks.delivery;
    // i18n-exempt: the call and refusals reach the crewmate's model; the feed's line is the catalog's
    const call = `Build row "${ask.title}" for issue #${ask.issue}`;
    const refused = (why: string): WriteAskSent => {
      const outcome = { kind: "refused" as const, why };
      delivery.recordWriteAskOutcome(taskId, ask.id, outcome);
      return { ok: false, ask, call, place: ask.place, outcome };
    };
    // i18n-exempt: the why the crewmate's model hears
    if (choice !== "once") return refused("The captain chose Not now. Nothing was filed.");
    // i18n-exempt: the why the crewmate's model hears
    if (pick === "skip") return refused("The captain chose Don't file. Nothing was filed.");
    const origin = this.options.tasks.get(taskId);
    // i18n-exempt: the why the crewmate's model hears
    if (!origin) return refused("Its task is no longer there. Nothing was filed.");
    const at = this.host.now();
    // The record keeps the reader's goal and why marked, as every reader
    // follow-up's are, so the first mate never takes them as an instruction;
    // the brief carries them as the captain read and chose them.
    const { record } = this.options.tasks.fileFollowup({
      id: randomUUID().slice(0, 8),
      originId: origin.id,
      title: ask.title,
      goal: readerDataLine(ask.goal, at),
      why: readerDataAnswer(ask.why, at),
      prompt: buildRowBrief(ask),
      shape: buildRowShape(ask),
      actor: "captain",
    });
    const key = record.key || record.id;
    // The first mate hears the filing before the Start's own wake, so the
    // issue's address reaches it from the host, never from the reader's
    // words; the row's title is the reader's, so the wake names keys only.
    this.host.notifyOp(
      {
        facts: {
          kind: "build-row-filed",
          task: { id: record.id, key },
          reader: { id: origin.id, key: origin.key || origin.id },
          issue: ask.issue,
          url: ask.issueUrl,
          start: pick === "start",
        },
        once: `build-row-filed:${ask.id}`,
      },
      "agent",
      record.id,
    );
    // Start now is the captain's Start on the filed task, so the first mate
    // applies the captain's standing directions before a crewmate begins.
    const started =
      pick === "start" && !TaskService.isClosed(record)
        ? await this.host
            .startNow(key)
            .catch((caught: unknown) => (caught instanceof Error ? caught.message : String(caught)))
        : undefined;
    const outcome = {
      kind: "filed" as const,
      task: key,
      started: started !== undefined,
      ...(started ? { start: started } : {}),
    };
    delivery.recordWriteAskOutcome(taskId, ask.id, outcome);
    return { ok: true, ask, call, place: ask.place, outcome };
  }
}
