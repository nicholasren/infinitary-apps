import { randomBytes } from "node:crypto";
import type { Core } from "@core/index";
import { seedTask } from "@core/tasks/seedTask";
import * as m from "@shared/i18n/messages.generated";
import { clearPhoneCards } from "./phoneCrewCards";

/**
 * The phone cards-run part's fixture (docs/automation.md, "A run's card"): one
 * automation rule whose run led to three tasks of the crew's own work, each
 * asking the captain one question, which the test home's real core gathers
 * on the rule's one run card. The rows are the desktop proof's plain
 * questions: a choice between closing an issue and keeping it open, the
 * crew's pick closing it.
 */
const RULE = "phone-harbour-intake";
const RUN_CARD = `card-run-${RULE}`;
const ISSUES = [501, 502, 503] as const;
const KEEP = "Keep it open";
const REVISED = "I checked again: the reporter runs the current release.";

type Until = (predicate: () => boolean) => Promise<void>;

function ask(issue: number, extra = "") {
  return {
    id: `ask-${issue}`,
    title: `Close issue #${issue} as a duplicate?`,
    body: `<p>${question(issue)}</p>${extra ? `<p>${extra}</p>` : ""}`,
    actions: [
      { id: "close", label: "Close it", default: true },
      { id: "keep", label: KEEP, declines: true as const },
    ],
  };
}

function question(issue: number): string {
  return `Issue #${issue} repeats issue #120, which the current release fixes.`;
}

export function phoneRunCardControls(core: Core, until: Until) {
  const cards = core.services.supervisor.cards;
  let rows: { task: string; card: string; issue: number }[] = [];
  const runCard = () => cards.snapshot().find((card) => card.id === RUN_CARD);
  const drawn = (cardId: string) =>
    (runCard()?.body ?? "").includes(`data-inf-run-row="${cardId}"`);
  const emit = (row: { task: string; issue: number }, extra = "") => {
    const id = cards.emitCrewmateCard(
      row.task,
      ask(row.issue, extra),
      "Scripted model",
      undefined,
      undefined,
      false,
    );
    // The author's turn ends, which brings its card to the stage, as a crewmate's report or idle does.
    cards.closeOut({ kind: "crewmate", taskId: row.task }, "idle");
    return id;
  };
  const steps = {
    /** Raises the run card with its three rows, alone on the phone, and answers its words. */
    async raise() {
      await clearPhoneCards(core);
      const tasks = core.services.tasks;
      const seeded = ISSUES.map((issue) => {
        const task = seedTask(tasks, {
          id: `phone-run-${issue}-${randomBytes(4).toString("hex")}`,
          title: `Triage issue #${issue}`,
          status: "idle",
          shape: { kind: "unclear", kind_source: "none", internal_step: true },
        });
        tasks.capture.saveOrigin(task.id, {
          kind: "automation",
          ruleId: RULE,
          name: "Harbour intake",
          run: 1,
        });
        return { task: task.id, issue };
      });
      rows = seeded.map((row) => ({ ...row, card: emit(row) }));
      await until(() => rows.every((row) => drawn(row.card)));
      cards.flushBroadcast();
      return {
        title: runCard()?.title ?? "",
        questions: ISSUES.map(question),
        keep: KEEP,
        revised: REVISED,
        send: m.cardRunSend(),
      };
    },
    /** Waits until the computer's draft of the run card holds this many rows picked to keep their issue open. */
    async kept(count: number) {
      const keeping = () =>
        core.services.cardDrafts
          .read()
          .find((draft) => draft.cardId === RUN_CARD)
          ?.answers.filter((answer) => answer.values.length === 1 && answer.values[0] === "keep")
          .length ?? 0;
      await until(() => keeping() === count);
      return { kept: keeping() };
    },
    /** The first row's task closes elsewhere, and the run card is drawn again without it. */
    async leave() {
      const first = rows[0];
      if (!first) throw new Error("Raise the run card first");
      core.services.tasks.close(first.task, {
        status: "dropped",
        reason: "cancelled",
        actor: "host",
      });
      // A list brings the run cards in step with the stack, as any view's read of the cards does.
      await core.dispatch("inf:cards:list", []);
      await until(() => !drawn(first.card) && rows.slice(1).every((row) => drawn(row.card)));
      cards.flushBroadcast();
      return { left: question(first.issue) };
    },
    /** The last row's own card is revised in place, and the run card draws its new words. */
    async revise() {
      const last = rows.at(-1);
      if (!last) throw new Error("Raise the run card first");
      emit(last, REVISED);
      await until(() => (runCard()?.body ?? "").includes(REVISED));
      cards.flushBroadcast();
      return {};
    },
    /** Waits for the run card to go, then answers each row's choice as its own card's record kept it. */
    async sent() {
      await until(() => !runCard());
      return {
        rows: await Promise.all(
          rows.map(async (row) => ({
            issue: row.issue,
            chosen: (await core.dispatch("inf:cards:past", [row.card]))?.ending.actionId ?? null,
          })),
        ),
      };
    },
  };
  return {
    /** Answers the part's commands - `run-card`, `run-card-kept-<count>`, `run-card-leave`, `run-card-revise` and
     * `run-card-sent` - and leaves every other command to the next owner. */
    async command(command: string): Promise<unknown> {
      const kept = /^POST run-card-kept-(\d+)$/.exec(command);
      if (kept) return steps.kept(Number(kept[1]));
      if (command === "POST run-card") return steps.raise();
      if (command === "POST run-card-leave") return steps.leave();
      if (command === "POST run-card-revise") return steps.revise();
      if (command === "POST run-card-sent") return steps.sent();
      return undefined;
    },
  };
}
