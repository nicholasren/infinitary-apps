import {
  CARD_ANSWERS_MAX_BYTES,
  CARD_MAX_ANSWERS,
  type Card,
  type CardAction,
  type CardAnswer,
  isPreviewBody,
  onStage,
} from "@shared/cards";
import { formatTime } from "@shared/i18n/format";
import * as m from "@shared/i18n/messages.generated";
import type { TaskRecord } from "../storage/taskRecordTypes";
import type { AutomationOrigin } from "../tasks/taskOrigin";
import { TaskService } from "../tasks/taskService";
import { escapeCardText } from "./cardText";
import { RUN_READER_ROW } from "./readerData";

/**
 * One card per automation rule (INF-7712 part 2, docs/automation.md, "A
 * run's card"): the decision cards of the crew's own work an automation's
 * runs led to stay in the record, each on its own task, and the stack
 * shows one host card per rule in their place, a row for each. A row is
 * answered through its own card's click (`CardActions.answerRunCard`), so
 * a write, a Build row, a consent and a question each reach the task that
 * asked exactly as a click on its own card would.
 */
export const RUN_CARD_PREFIX = "card-run-";

/** How many rows take an answer at once; the rest wait in the card's fold, never dropped. */
export const RUN_CARD_ROWS = 8;

/** A row's choice on the run card: the action its own card would run. */
export const RUN_ROW_FIELD = "inf-run-";

export function runCardIdOf(ruleId: string): string {
  return `${RUN_CARD_PREFIX}${ruleId}`;
}

export function isRunCard(cardId: string): boolean {
  return cardId.startsWith(RUN_CARD_PREFIX);
}

export function runRowFieldOf(cardId: string): string {
  return `${RUN_ROW_FIELD}${cardId}`;
}

/**
 * A field of a row's own body as the run card names it: two rows' cards
 * may each ask a question named alike, so each row's names, ids and the
 * attributes that point at them carry the row's own prefix.
 */
export function runRowOwnFieldOf(cardId: string, name: string): string {
  return `${runRowFieldOf(cardId)}:${name}`;
}

/** The answers the run card's click carried for one row's own fields, under their own names. */
export function rowOwnAnswers(
  cardId: string,
  answers: readonly CardAnswer[] | undefined,
): CardAnswer[] {
  const prefix = runRowOwnFieldOf(cardId, "");
  return (answers ?? [])
    .filter((answer) => answer.name.startsWith(prefix))
    .map((answer) => ({ ...answer, name: answer.name.slice(prefix.length) }));
}

/** The row marks a run card's body carries: each listed card and the offer of it the card drew. */
const ROW_MARK = /data-inf-run-row="([^"]*)" data-inf-run-offer="([^"]*)"/g;

/**
 * The rows a run card's body drew, each with the offer of its own card it
 * showed: what its click answers, and nothing that joined or changed after.
 */
export function rowsDrawn(body: string): { cardId: string; offerId: string }[] {
  return [...body.matchAll(ROW_MARK)].map((match) => ({
    cardId: unescapeAttr(match[1] ?? ""),
    offerId: unescapeAttr(match[2] ?? ""),
  }));
}

function unescapeAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** The two buttons' host operation argument: which answer, and for which rule. */
export function runCardArg(answer: "send" | "decline", ruleId: string): string {
  return `${answer}:${ruleId}`;
}

export function parseRunCardArg(
  arg: string | undefined,
): { answer: "send" | "decline"; ruleId: string } | undefined {
  const at = arg?.indexOf(":") ?? -1;
  if (!arg || at < 0) return undefined;
  const answer = arg.slice(0, at);
  const ruleId = arg.slice(at + 1);
  if ((answer !== "send" && answer !== "decline") || !ruleId) return undefined;
  return { answer, ruleId };
}

/** One card the run card lists: the version the stage shows, its task, and the run it came from. */
export type RunRow = { card: Card; task: TaskRecord; run: AutomationOrigin; at: number };

/** A row that left the run card while it stood: its card's title, its task, how it ended, and whether a reader wrote it. */
export type FinishedRow = { title: string; key: string; how: string; reader?: boolean };

/** What the run card keeps of a row it listed. */
type ListedRow = { title: string; key: string; reader?: boolean };

/** What the run cards read and write, each through the card service that owns the stack. */
export type RunCardsHost = {
  /** The open cards as the card service keeps them. */
  cards(): Iterable<Card>;
  /** A card as the stage shows it, with the app's Decline (`CardService.shown`). */
  shown(id: string): Card | undefined;
  /** The open card by id. */
  get(id: string): Card | undefined;
  task(id: string): TaskRecord | undefined;
  /** The run a task's work came from and when that was kept, in one read (`TaskCapture.automationRunKept`). */
  runOf(taskId: string): { run: AutomationOrigin; at: number } | undefined;
  /** Whether a captain's validation question is this card (`LiveValidation`): it keeps its own card. */
  validationCard(task: TaskRecord, cardId: string): boolean;
  put(card: Card, options: { revise?: boolean }): void;
  takeDown(id: string, resolution: string): void;
};

/**
 * Whether the run card takes a card as a row (INF-7712 part 2): a decision
 * the captain answers with one of its buttons and nothing else, from the
 * crew's own work an automation run led to. The task is the crew's (its
 * `internal_step`, which the host sets from an automation's origin or the
 * first mate declares) and keeps a run; a task the captain started, or the
 * one the first mate kept as a run's answer, keeps its own cards.
 *
 * A merge, a plan, a preview, a validation question, a required action, a
 * put-off, a browser or a picture keeps its own card: those decide a change
 * or need the card's own controls. A crewmate's decision joins only with
 * a body the run card can draw as it is: no script, no field of its own and
 * no picture or media. Whether it declared itself a question (`asking`) is
 * not read, since the card store keeps no such column and a restart would
 * put every row back on the stack. The app's own approval card of the task's
 * held calls joins whole, since its rows' fields are named by their asks.
 */
export function takesRow(card: Card, task: TaskRecord | undefined): boolean {
  if (!task || TaskService.isClosed(task) || task.shape?.internal_step !== true) return false;
  if (card.taskId !== task.id || card.status !== "ready" || !onStage(card)) return false;
  if (card.actions.length === 0 || card.ended || card.reviewTaskId) return false;
  if (card.requiredActions || card.attachment || card.designOnly || card.answering) return false;
  if ((card.pictures?.length ?? 0) > 0 || (card.files?.length ?? 0) > 0) return false;
  if (isPreviewBody(card.body)) return false;
  const plain = card.actions.every(
    (action) =>
      !action.until &&
      !action.care &&
      !action.passes &&
      (!action.effect || (action.effect.kind === "request_write" && !action.effect.pick)),
  );
  if (!plain) return false;
  if (card.author === "host")
    return card.actions.every(
      (action) => action.effect?.kind === "request_write" && action.effect.integration,
    );
  return card.author === "crewmate" && !OWN_CONTROLS.test(card.body) && !UNQUOTED.test(card.body);
}

/**
 * What only a card's own frame can draw: a script, a button, a picture or a
 * recording. A question's own fields - choices, ticks, a written-in answer -
 * are drawn in its row under the row's own names (`runRowOwnFieldOf`).
 */
const OWN_CONTROLS =
  /<script\b|<(?:button|iframe|img|video|audio|object|embed|form)\b|<input\b[^>]*\btype="?(?:file|password|image|submit|reset|button)\b|data-inf-(?:demo|sound)/i;

/** A name, id or pointer not in double quotes, which the row's prefix could not reach. */
const UNQUOTED =
  /\s(?:name|id|for|list|aria-labelledby|aria-describedby|aria-controls)\s*=\s*(?!")/i;

/** Give a row's own fields, and what points at them, the row's prefix. */
function scopedBody(cardId: string, body: string): string {
  return body.replace(
    /(\s)(name|id|for|list|aria-labelledby|aria-describedby|aria-controls)="([^"]*)"/gi,
    (_all, space: string, attr: string, value: string) => {
      const scoped = value
        .split(/(\s+)/)
        .map((part) => (part.trim() ? escapeCardText(runRowOwnFieldOf(cardId, part)) : part))
        .join("");
      return `${space}${attr}="${scoped}"`;
    },
  );
}

/** The action Not now answers a row with: its own way to say no, or a Not now on an approval card. */
export function decliningAction(card: Pick<Card, "actions">): CardAction | undefined {
  return (
    card.actions.find((action) => action.declines) ??
    card.actions.find(
      (action) => action.effect?.kind === "request_write" && action.effect.integration === "deny",
    )
  );
}

/** The action a row comes picked with: the crew's pick, its card's default. */
function crewPick(card: Pick<Card, "actions">): CardAction | undefined {
  return card.actions.find((action) => action.default) ?? card.actions[0];
}

/**
 * The run cards' owner inside the card service: which open cards each
 * rule's card lists, the card itself kept in step with them, and the rows
 * that finished while it stood. A card is hidden from the stack only while
 * its rule's run card is up and lists it (`reconcile`), so no card is ever out
 * of sight without a card that shows it.
 */
export class RunCards {
  /** Rows that left each rule's card while it stood, newest last; gone with the card. */
  private readonly finished = new Map<string, FinishedRow[]>();
  /** The cards each rule's card last listed, to tell a row that left from one never shown. */
  private readonly listed = new Map<string, Map<string, ListedRow>>();
  /** Rows the captain answered on the run card itself, by card id, with the answer's label. */
  private readonly answered = new Map<string, string>();
  /** While the run card's answer reaches its rows, the cards stay as they were. */
  private held: Set<string> | undefined;
  private last = new Set<string>();
  /** When a run fired (`schedule_runs.fired_at`), bound once the Scheduler's store exists. */
  private firedAt: ((runId: number) => number | undefined) | undefined;

  constructor(private readonly host: RunCardsHost) {}

  /**
   * Read each run's firing time for the card's title; a run whose record
   * is gone (runs are kept 30 days) reads as when its task kept the run.
   */
  bindFiredAt(read: (runId: number) => number | undefined): void {
    this.firedAt = read;
  }

  /** The open run card that lists this card in its place, for a shortcut that would show it. */
  showing(cardId: string): string | undefined {
    if (!this.last.has(cardId)) return undefined;
    for (const [ruleId, rows] of this.listed)
      if (rows.has(cardId) && this.host.get(runCardIdOf(ruleId))) return runCardIdOf(ruleId);
    return undefined;
  }

  /** Every rule's rows, oldest first. */
  rows(): Map<string, RunRow[]> {
    const byRule = new Map<string, RunRow[]>();
    for (const open of this.host.cards()) {
      if (isRunCard(open.id) || !open.taskId || open.author === "firstmate") continue;
      const task = this.host.task(open.taskId);
      if (task?.shape?.internal_step !== true) continue;
      const card = this.host.shown(open.id);
      if (!card || !takesRow(card, task)) continue;
      const kept = this.host.runOf(task.id);
      if (!kept || this.host.validationCard(task, card.id)) continue;
      const rows = byRule.get(kept.run.ruleId) ?? [];
      const fired = kept.run.run !== undefined ? this.firedAt?.(kept.run.run) : undefined;
      rows.push({ card, task, run: kept.run, at: fired ?? kept.at });
      byRule.set(kept.run.ruleId, rows);
    }
    for (const rows of byRule.values())
      rows.sort(
        (a, b) => a.card.createdAt - b.card.createdAt || a.card.id.localeCompare(b.card.id),
      );
    return byRule;
  }

  /**
   * The rows a click on a rule's card answers: those its body drew
   * (`rowsDrawn`) whose own card still shows the offer drawn there. A card
   * that joined, or changed, since the captain read it is left open, and
   * the run card raised next lists it again.
   */
  answerable(ruleId: string, body: string): RunRow[] {
    const rows = new Map((this.rows().get(ruleId) ?? []).map((row) => [row.card.id, row]));
    return rowsDrawn(body).flatMap(({ cardId, offerId }) => {
      const row = rows.get(cardId);
      return row && (row.card.offerId ?? "") === offerId ? [row] : [];
    });
  }

  /**
   * Answer rows with no reconcile under way: the run card the captain
   * answered is gone and its rows still open, and one raised in between
   * would list them again only to be revised at once.
   */
  holding(answer: () => void): void {
    this.held = this.last;
    try {
      answer();
    } finally {
      this.held = undefined;
    }
  }

  /** A row the captain answered on the run card, with the label of the answer it got. */
  noteAnswered(cardId: string, label: string): void {
    this.answered.set(cardId, label);
  }

  /**
   * Bring each rule's card in step with its rows: raised with its first
   * row, revised in place as rows come and go, and taken down once none is
   * left. A row that left since the card last drew is counted as finished.
   * Answers the ids of the cards an open run card lists, which the stack
   * draws only there: none is hidden without a card that shows it.
   */
  reconcile(): Set<string> {
    if (this.held) return this.held;
    const held = new Set<string>();
    const rows = this.rows();
    for (const [ruleId, ruleRows] of rows) {
      const id = runCardIdOf(ruleId);
      const before = this.listed.get(ruleId) ?? new Map<string, ListedRow>();
      const now = new Set(ruleRows.map((row) => row.card.id));
      const finished = this.finished.get(ruleId) ?? [];
      for (const [cardId, row] of before) {
        if (now.has(cardId)) continue;
        finished.push({ ...row, how: this.answered.get(cardId) ?? m.cardRunRowLeft() });
        this.answered.delete(cardId);
      }
      this.finished.set(ruleId, finished);
      this.listed.set(ruleId, new Map(ruleRows.map((row) => [row.card.id, listedRow(row)])));
      const open = this.host.get(id);
      const card = runCard(ruleId, ruleRows, finished);
      if (!same(open, card))
        this.host.put(open ? { ...card, createdAt: open.createdAt } : card, { revise: !!open });
      if (this.host.get(id)) for (const row of ruleRows) held.add(row.card.id);
    }
    for (const open of [...this.host.cards()]) {
      if (!isRunCard(open.id)) continue;
      const ruleId = open.id.slice(RUN_CARD_PREFIX.length);
      if (rows.has(ruleId)) continue;
      this.host.takeDown(open.id, "no-rows-left");
    }
    for (const ruleId of [...this.listed.keys()]) {
      if (rows.has(ruleId)) continue;
      for (const cardId of this.listed.get(ruleId)?.keys() ?? []) this.answered.delete(cardId);
      this.listed.delete(ruleId);
      this.finished.delete(ruleId);
    }
    this.last = held;
    return held;
  }
}

function same(open: Card | undefined, card: Card): boolean {
  return (
    !!open &&
    open.title === card.title &&
    open.body === card.body &&
    open.priority === card.priority
  );
}

/**
 * A rule's card: its name and the time of its earliest run still asking,
 * one row per card it lists - the task that asks, its card's title and
 * body as written, and its buttons as one choice with the crew's pick
 * chosen - the rows past `RUN_CARD_ROWS` named in a fold to answer next,
 * and the rows that finished while it stood counted in another.
 */
export function runCard(ruleId: string, rows: readonly RunRow[], finished: readonly FinishedRow[]) {
  const first = rows[0];
  if (!first) throw new Error("A run card lists at least one row.");
  const text = escapeCardText;
  const rule = rows.find((row) => row.run.name)?.run.name ?? m.cardRunUnnamed();
  const at = Math.min(...rows.map((row) => row.at));
  const shown = answerableRows(rows);
  const waiting = rows.slice(shown.length);
  const rowLines = shown.map(({ row, body }, index) => {
    const field = text(runRowFieldOf(row.card.id));
    const pick = crewPick(row.card);
    return [
      `<li class="inf-build" data-inf-run-row="${text(row.card.id)}" data-inf-run-offer="${text(row.card.offerId ?? "")}">`,
      '<div class="inf-ask-head">',
      `<span class="inf-ask-n">${index + 1}</span>`,
      `<span class="inf-ask-name">${text(row.card.title)}</span>`,
      `<span class="inf-mono inf-muted">${text(row.task.key || row.task.id)}</span>`,
      "</div>",
      row.task.shape?.unsafe_data_reader === true
        ? `<p class="inf-muted" ${RUN_READER_ROW}>${text(m.cardRunRowUnsafe())}</p>`
        : "",
      `<div class="inf-build-facts">${body}</div>`,
      `<fieldset class="inf-build-choice" data-inf-options-only><legend>${text(m.cardRunRowChoice({ task: row.task.key || row.task.id }))}</legend>`,
      ...row.card.actions.map(
        (action) =>
          `<label><input type="radio" name="${field}" value="${text(action.id)}"${action.id === pick?.id ? " data-inf-recommended" : ""}> ${text(action.label)}</label>`,
      ),
      "</fieldset>",
      "</li>",
    ].join("");
  });
  const nameRow = (row: ListedRow, how?: string) =>
    `<li${row.reader ? ` ${RUN_READER_ROW}` : ""}><span class="inf-mono">${text(row.key)}</span> ${text(row.title)}${how ? `: ${text(how)}` : ""}</li>`;
  return {
    id: runCardIdOf(ruleId),
    author: "host" as const,
    priority: Math.max(...rows.map((row) => row.card.priority)),
    title: m.cardRunTitle({ rule, time: formatTime(at, { hour: "numeric", minute: "2-digit" }) }),
    meta: m.cardRunMeta(),
    answeredBy: "firstmate" as const,
    body: [
      `<p>${text(m.cardRunLead({ count: rows.length }))}</p>`,
      `<p>${text(m.cardRunHow())}</p>`,
      `<ol class="inf-asks inf-run-rows">${rowLines.join("")}</ol>`,
      ...(waiting.length > 0
        ? [
            `<details class="inf-run-waiting"><summary>${text(m.cardRunWaiting({ count: waiting.length }))}</summary>`,
            `<p>${text(m.cardRunWaitingHow())}</p>`,
            `<ul>${waiting.map((row) => nameRow(listedRow(row))).join("")}</ul>`,
            "</details>",
          ]
        : []),
      ...(finished.length > 0
        ? [
            `<details class="inf-run-finished"><summary>${text(m.cardRunFinished({ count: finished.length }))}</summary>`,
            `<ul>${finished.map((row) => nameRow(row, row.how)).join("")}</ul>`,
            "</details>",
          ]
        : []),
      '<dl class="inf-asks-buttons">',
      `<dt>${text(m.cardRunSend())}</dt><dd>${text(m.cardRunSendWords())}</dd>`,
      `<dt>${text(m.cardRunDecline())}</dt><dd>${text(m.cardRunDeclineWords())}</dd>`,
      "</dl>",
    ].join(""),
    actions: [
      {
        id: "send",
        label: m.cardRunSend(),
        variant: "primary" as const,
        default: true,
        effect: {
          kind: "host" as const,
          op: "answer-run-card" as const,
          arg: runCardArg("send", ruleId),
        },
      },
      {
        id: "decline",
        label: m.cardRunDecline(),
        variant: "secondary" as const,
        declines: true as const,
        effect: {
          kind: "host" as const,
          op: "answer-run-card" as const,
          arg: runCardArg("decline", ruleId),
        },
      },
    ],
    status: "ready" as const,
    createdAt: first.card.createdAt,
  } satisfies Card;
}

/** What the run card keeps of a row: its card's title, its task, and whether a reader wrote it. */
function listedRow(row: RunRow): ListedRow {
  return {
    title: row.card.title,
    key: row.task.key || row.task.id,
    ...(row.task.shape?.unsafe_data_reader === true ? { reader: true } : {}),
  };
}

/**
 * The rows that take an answer now, each with its body under the row's own
 * names: at most `RUN_CARD_ROWS`, and fewer when one more would carry more
 * fields, or longer answers, than a card's click may send
 * (`CARD_MAX_ANSWERS`, `CARD_ANSWERS_MAX_BYTES`), so every drawn choice
 * stays answerable. The first row is always drawn; the rest wait in the fold.
 */
function answerableRows(rows: readonly RunRow[]): { row: RunRow; body: string }[] {
  const drawn: { row: RunRow; body: string }[] = [];
  let fields = 0;
  let bytes = 0;
  for (const row of rows.slice(0, RUN_CARD_ROWS)) {
    const body = scopedBody(row.card.id, row.card.body);
    const names = new Set([...body.matchAll(/\sname="([^"]*)"/gi)].map((match) => match[1] ?? ""));
    names.add(runRowFieldOf(row.card.id));
    const longest = Math.max(
      0,
      ...[...body.matchAll(/\svalue="([^"]*)"/gi)].map((match) => (match[1] ?? "").length),
      ...row.card.actions.map((action) => action.id.length),
    );
    const rowBytes = [...names].reduce(
      (sum, name) => sum + Buffer.byteLength(name, "utf8") + longest + ANSWER_OVERHEAD,
      0,
    );
    if (
      drawn.length > 0 &&
      (fields + names.size > CARD_MAX_ANSWERS || bytes + rowBytes > CARD_ANSWERS_MAX_BYTES)
    )
      break;
    fields += names.size;
    bytes += rowBytes;
    drawn.push({ row, body });
  }
  return drawn;
}

/** The JSON around one answer's name and value: `{"name":"","values":[""],"changed":false},`. */
const ANSWER_OVERHEAD = 48;
