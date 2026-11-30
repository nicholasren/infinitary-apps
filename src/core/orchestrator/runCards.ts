import {
  ANYTHING_ELSE_ANSWER,
  ANYTHING_ELSE_MAX_CHARS,
  CARD_ANSWER_TEXT_MAX,
  CARD_ANSWERS_MAX_BYTES,
  CARD_MAX_ANSWERS,
  CARD_WRITTEN_MAX,
  type Card,
  type CardAction,
  type CardAnswer,
  isPreviewBody,
  onStage,
} from "@shared/cards";
import { formatTime } from "@shared/i18n/format";
import * as m from "@shared/i18n/messages.generated";
import { MAX_CARD_BODY_LENGTH } from "../pi/cardBodyFile";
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

/**
 * A row's fields on the run card, by its place on the card: its choice is
 * `inf-run-<n>`, and each name or id of its own body becomes a short alias,
 * `inf-run-<n>-<k>`, which the host maps back (`DrawnRow.aliases`). The
 * alias keeps every name within the wire's bound (`CARD_ANSWER_NAME_MAX`)
 * and two rows' questions named alike apart.
 */
const RUN_ROW_FIELD = "inf-run-";

export function runCardIdOf(ruleId: string): string {
  return `${RUN_CARD_PREFIX}${ruleId}`;
}

export function isRunCard(cardId: string): boolean {
  return cardId.startsWith(RUN_CARD_PREFIX);
}

/**
 * One row as an offer of the run card drew it, kept by the host beside
 * that offer: the card it answers and the offer of it shown, the row's
 * choice field, and its own fields under their aliases. A click answers
 * from this list alone, never from the markup, which a row's own body
 * shares.
 */
export type DrawnRow = {
  cardId: string;
  offerId: string;
  lifecycleId?: string;
  /** The row's choice: one of its card's actions. */
  field: string;
  /** Each alias the row's body names a field with, mapped to the name its own card gave it. */
  aliases: ReadonlyMap<string, string>;
  /** The aliases its controls answer under, each one a click must read. */
  names: readonly string[];
};

/** The answers a click carried for one drawn row's own fields, under the names its own card gave them. */
export function rowOwnAnswers(
  row: DrawnRow,
  answers: readonly CardAnswer[] | undefined,
): CardAnswer[] {
  return (answers ?? []).flatMap((answer) => {
    if (!row.names.includes(answer.name)) return [];
    const name = row.aliases.get(answer.name);
    return name ? [{ ...answer, name }] : [];
  });
}

function unescapeAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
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
 * or need the card's own frame. A crewmate's decision joins with a body the
 * run card can draw as it is - words, and a question's own choices, ticks,
 * selects and written-in fields under the row's aliases - but no script,
 * button, picture or media, and no field named outside quotes. Whether it
 * declared itself a question (`asking`) is not read, since the card store
 * keeps no such column and a restart would put every row back on the stack.
 * The app's own approval card of the task's held calls joins whole, since
 * its rows' fields are its own form.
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
 * are drawn in its row under the row's aliases (`aliasedRow`).
 */
const OWN_CONTROLS =
  /<script\b|<(?:button|iframe|img|video|audio|object|embed|form)\b|<input\b[^>]*\btype=["']?(?:file|password|image|submit|reset|button)\b|data-inf-(?:demo|sound)/i;

/** A name, id or pointer outside quotes, which no alias could reach. */
const UNQUOTED =
  /\s(?:name|id|for|list|aria-labelledby|aria-describedby|aria-controls)\s*=\s*(?!["'])/i;

/** The attributes that name a field or point at one; the aria ones hold a list of ids. */
const NAMING =
  /(\s)(name|id|for|list|aria-labelledby|aria-describedby|aria-controls)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;

/**
 * A row's body under its aliases: each distinct name or id, read from its
 * attribute as the browser would, becomes `inf-run-<n>-<k>`, and every
 * attribute naming it the same alias, so a label still points at its box.
 */
function aliasedRow(
  n: number,
  body: string,
): { body: string; aliases: Map<string, string>; names: string[] } {
  const byName = new Map<string, string>();
  const aliases = new Map<string, string>();
  const names = new Set<string>();
  const aliasOf = (original: string) => {
    const known = byName.get(original);
    if (known) return known;
    const alias = `${RUN_ROW_FIELD}${n}-${byName.size}`;
    byName.set(original, alias);
    aliases.set(alias, original);
    return alias;
  };
  const aliased = body.replace(
    NAMING,
    (_all, space: string, attr: string, double?: string, single?: string) => {
      const value = unescapeAttr(double ?? single ?? "");
      const list = /^aria-/i.test(attr);
      const parts = list ? value.split(/\s+/).filter(Boolean) : [value];
      const named = parts.map(aliasOf);
      if (attr.toLowerCase() === "name") for (const alias of named) names.add(alias);
      return `${space}${attr}="${named.join(" ")}"`;
    },
  );
  return { body: aliased, aliases, names: [...names] };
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
 * rule's card lists, the card itself kept in step with them, the rows each
 * of its offers drew, and the rows that finished while it stood. A card is
 * hidden from the stack only while its rule's run card is up and lists it
 * (`reconcile`), so no card is ever out of sight without a card that shows it.
 */
export class RunCards {
  /** Rows that left each rule's card while it stood, newest last; gone with the card. */
  private readonly finished = new Map<string, FinishedRow[]>();
  /** The cards each rule's card last listed, to tell a row that left from one never shown. */
  private readonly listed = new Map<string, Map<string, ListedRow>>();
  /** The rows each offer of a rule's card drew, for the offers the stack may still show. */
  private readonly drawn = new Map<string, Map<string, DrawnRow[]>>();
  /** Rows the captain answered on the run card itself, by card id, with the answer's label. */
  private readonly answered = new Map<string, string>();
  /** While the run card's answer reaches its rows, the cards stay as they were. */
  private held: Set<string> | undefined;
  private last = new Set<string>();
  /** Each listed card's run card, as the last reconcile published it. */
  private shownIn = new Map<string, string>();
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

  /**
   * The open run card that lists this card in its place, as the last
   * reconcile left the stack: a read, so a task view never redraws cards.
   */
  showing(cardId: string): string | undefined {
    const id = this.shownIn.get(cardId);
    return id && this.host.get(id) ? id : undefined;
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
      const fired = kept.run.run !== undefined ? this.firedAt?.(kept.run.run) : undefined;
      const row = { card, task, run: kept.run, at: fired ?? kept.at };
      // A card whose row alone would pass what a card may hold or send keeps its own card.
      if (!fits(runCard(kept.run.ruleId, [row], []).card, [row])) continue;
      const rows = byRule.get(kept.run.ruleId) ?? [];
      rows.push(row);
      byRule.set(kept.run.ruleId, rows);
    }
    for (const rows of byRule.values())
      rows.sort(
        (a, b) => a.card.createdAt - b.card.createdAt || a.card.id.localeCompare(b.card.id),
      );
    return byRule;
  }

  /**
   * The rows a click on an offer of a rule's card answers: those that offer
   * drew whose own card still shows the offer drawn there. A card that
   * joined, or changed, since the captain read it is left open, and the run
   * card raised next lists it again. An offer the host kept no rows for
   * answers none.
   */
  answerable(ruleId: string, offerId: string): { row: RunRow; drawn: DrawnRow }[] {
    const rows = new Map((this.rows().get(ruleId) ?? []).map((row) => [row.card.id, row]));
    return (this.drawn.get(ruleId)?.get(offerId) ?? []).flatMap((drawn) => {
      const row = rows.get(drawn.cardId);
      return row && (row.card.offerId ?? "") === drawn.offerId ? [{ row, drawn }] : [];
    });
  }

  /**
   * Whether a Send my picks carries a whole reading of the offer it
   * answers: the offer's rows are known, and each row it would answer has
   * its choice, one of its card's actions, and an answer for every field of
   * its own. A missing reading never stands for a yes.
   */
  complete(ruleId: string, offerId: string, answers: readonly CardAnswer[] | undefined): boolean {
    if (!this.drawn.get(ruleId)?.has(offerId)) return false;
    const read = new Map((answers ?? []).map((answer) => [answer.name, answer]));
    return this.answerable(ruleId, offerId).every(({ row, drawn }) => {
      const choice = read.get(drawn.field)?.values[0];
      return (
        row.card.actions.some((action) => action.id === choice) &&
        drawn.names.every((name) => read.has(name))
      );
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
    const shownIn = new Map<string, string>();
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
      const { card, drawn } = runCard(ruleId, ruleRows, finished);
      if (!same(open, card))
        this.host.put(open ? { ...card, createdAt: open.createdAt } : card, { revise: !!open });
      this.keepDrawn(ruleId, drawn);
      if (this.host.get(id))
        for (const row of ruleRows) {
          held.add(row.card.id);
          shownIn.set(row.card.id, id);
        }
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
      this.drawn.delete(ruleId);
    }
    this.last = held;
    this.shownIn = shownIn;
    return held;
  }

  /**
   * Keep the rows the rule's card now offers beside its offer, and drop
   * those of offers the stack no longer shows: the card's own and, while a
   * revision waits on the stage, the one the stage still shows.
   */
  private keepDrawn(ruleId: string, drawn: DrawnRow[]): void {
    const id = runCardIdOf(ruleId);
    const offer = this.host.get(id)?.offerId;
    if (!offer) return;
    const kept = this.drawn.get(ruleId) ?? new Map<string, DrawnRow[]>();
    kept.set(offer, drawn);
    const live = new Set([offer, this.host.shown(id)?.offerId]);
    for (const known of [...kept.keys()]) if (!live.has(known)) kept.delete(known);
    this.drawn.set(ruleId, kept);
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
 * A rule's card and the rows it draws: its name and the time of its
 * earliest run still asking, one row per card it lists - the task that
 * asks, its card's title and body under the row's aliases, and its buttons
 * as one choice with the crew's pick chosen - the rows past what one card
 * may hold or send (`RUN_CARD_ROWS`, `fits`) named in a fold to answer
 * next, and the rows that finished while it stood counted in another.
 */
export function runCard(
  ruleId: string,
  rows: readonly RunRow[],
  finished: readonly FinishedRow[],
): { card: Card; drawn: DrawnRow[] } {
  if (rows.length === 0) throw new Error("A run card lists at least one row.");
  // The most rows that fit, and never fewer than one: a row that fits alone is all `rows()` lists.
  for (let count = Math.min(RUN_CARD_ROWS, rows.length); ; count--) {
    const drawn = composed(ruleId, rows, count, finished);
    if (count === 1 || fits(drawn.card, rows.slice(0, count))) return drawn;
  }
}

function composed(
  ruleId: string,
  rows: readonly RunRow[],
  count: number,
  finished: readonly FinishedRow[],
): { card: Card; drawn: DrawnRow[] } {
  const first = rows[0] as RunRow;
  const text = escapeCardText;
  const rule = rows.find((row) => row.run.name)?.run.name ?? m.cardRunUnnamed();
  const at = Math.min(...rows.map((row) => row.at));
  const shown = rows.slice(0, count);
  const waiting = rows.slice(count);
  const drawn: DrawnRow[] = [];
  const rowLines = shown.map((row, index) => {
    const field = `${RUN_ROW_FIELD}${index}`;
    const own = aliasedRow(index, row.card.body);
    drawn.push({
      cardId: row.card.id,
      offerId: row.card.offerId ?? "",
      ...(row.card.lifecycleId ? { lifecycleId: row.card.lifecycleId } : {}),
      field,
      aliases: own.aliases,
      names: own.names,
    });
    const pick = crewPick(row.card);
    return [
      // The offer drawn is part of the body, so a row whose own card changes revises the run card.
      `<li class="inf-build" data-inf-run-row="${text(row.card.id)}" data-inf-run-offer="${text(row.card.offerId ?? "")}">`,
      '<div class="inf-ask-head">',
      `<span class="inf-ask-n">${index + 1}</span>`,
      `<span class="inf-ask-name">${text(row.card.title)}</span>`,
      `<span class="inf-mono inf-muted">${text(row.task.key || row.task.id)}</span>`,
      "</div>",
      row.task.shape?.unsafe_data_reader === true
        ? `<p class="inf-muted" ${RUN_READER_ROW}>${text(m.cardRunRowUnsafe())}</p>`
        : "",
      `<div class="inf-build-facts">${own.body}</div>`,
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
  const card = {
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
  return { card, drawn };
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
 * Whether a composed run card stays within what a card may hold
 * (`MAX_CARD_BODY_LENGTH`) and its click may send: every answer it can
 * carry - each row's choice and own fields at their longest, their labels,
 * written-in words, and the card's own field - within `CARD_MAX_ANSWERS`
 * and `CARD_ANSWERS_MAX_BYTES`, so no drawn choice is ever unsendable.
 */
function fits(card: Card, rows: readonly RunRow[]): boolean {
  if (card.body.length > MAX_CARD_BODY_LENGTH) return false;
  // The card's own field: its name and the longest words it takes.
  let fields = 1;
  let bytes = answerBytes(ANYTHING_ELSE_ANSWER, 0, ANYTHING_ELSE_MAX_CHARS * UTF8_MOST);
  rows.forEach((row, index) => {
    const most = mostAnswers(index, row.card);
    fields += most.length;
    for (const answer of most) bytes += answer;
  });
  return fields <= CARD_MAX_ANSWERS && bytes <= CARD_ANSWERS_MAX_BYTES;
}

/** The most bytes a UTF-8 character typed into a field takes. */
const UTF8_MOST = 3;

/**
 * The JSON bytes of one answer at its longest, as `cardAnswersBytes`
 * counts: the record around it, its name, its values and their labels, and
 * the words of a Something else row.
 */
function answerBytes(name: string, values: number, written: number): number {
  const shell = JSON.stringify({
    name,
    values: [],
    labels: [],
    changed: false,
    written: "",
    skipped: true,
  });
  return Buffer.byteLength(shell, "utf8") + values + written + 1;
}

/**
 * The longest answer each field of a row can send, one entry per field:
 * its choice among its card's actions, then each name of its own body. A
 * typed field counts its own `maxlength`, else the most one value may hold
 * (`CARD_ANSWER_TEXT_MAX`); labels count once per row as the row's words.
 */
function mostAnswers(index: number, card: Card): number[] {
  const quoted = (value: string) => Buffer.byteLength(JSON.stringify(value), "utf8") + 1;
  const choice = Math.max(
    0,
    ...card.actions.map((action) => quoted(action.id) + quoted(action.label)),
  );
  const own = aliasedRow(index, card.body);
  const byName = new Map<string, { single: number; multiple: number }>();
  const add = (alias: string, value: number, multiple: boolean) => {
    const entry = byName.get(alias) ?? { single: 0, multiple: 0 };
    if (multiple) entry.multiple += value;
    else entry.single = Math.max(entry.single, value);
    byName.set(alias, entry);
  };
  for (const tag of own.body.match(/<input\b[^>]*>/gi) ?? []) {
    const name = attrOf(tag, "name");
    if (!name) continue;
    const type = (attrOf(tag, "type") ?? "text").toLowerCase();
    const value = attrOf(tag, "value") ?? "";
    if (type === "radio") add(name, quoted(value), false);
    else if (type === "checkbox") add(name, quoted(value), true);
    else if (type === "hidden") add(name, quoted(value), false);
    else add(name, typed(tag), false);
  }
  for (const tag of own.body.match(/<textarea\b[^>]*>/gi) ?? []) {
    const name = attrOf(tag, "name");
    if (name) add(name, typed(tag), false);
  }
  for (const select of own.body.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/gi)) {
    const name = attrOf(select[1] ?? "", "name");
    if (!name) continue;
    const multiple = /\smultiple\b/i.test(select[1] ?? "");
    for (const option of (select[2] ?? "").matchAll(/<option\b([^>]*)>([^<]*)/gi))
      add(name, quoted(attrOf(option[1] ?? "", "value") ?? option[2] ?? ""), multiple);
  }
  const writeIns = (own.body.match(/data-inf-write-in/gi) ?? []).length;
  const words = Buffer.byteLength(JSON.stringify(own.body.replace(/<[^>]*>/g, "")), "utf8");
  const answers = [answerBytes(`${RUN_ROW_FIELD}${index}`, choice, 0)];
  for (const alias of own.names) {
    const entry = byName.get(alias) ?? { single: 0, multiple: 0 };
    answers.push(answerBytes(alias, entry.single + entry.multiple, 0));
  }
  // The labels the row's answers carry are its own words, and each written-in row adds its words.
  answers[0] = (answers[0] ?? 0) + words + writeIns * CARD_WRITTEN_MAX * UTF8_MOST;
  return answers;
}

/** The longest words a typed field takes, as JSON. */
function typed(tag: string): number {
  const max = Number(attrOf(tag, "maxlength"));
  const chars =
    Number.isInteger(max) && max >= 0 ? Math.min(max, CARD_ANSWER_TEXT_MAX) : CARD_ANSWER_TEXT_MAX;
  return chars * UTF8_MOST + 3;
}

/** An attribute of one tag, in double or single quotes, as the browser reads it. */
function attrOf(tag: string, attr: string): string | undefined {
  const found = new RegExp(`\\s${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(tag);
  return found ? unescapeAttr(found[1] ?? found[2] ?? "") : undefined;
}
