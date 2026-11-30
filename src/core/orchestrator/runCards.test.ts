/**
 * INF-7712 part 2, the plan the captain approved: "Each automation run owns
 * one card, titled by its rule and time. A task with that origin raises no
 * card of its own." Each case drives a real CrewSupervisor through the crew
 * harness (tests/helpers/crewHarness.ts): crew tasks an automation's run led
 * to raise their questions, and the stack the views draw shows one run card
 * whose Send my picks and Not now answer each through its own card.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DECLINE_ACTION_ID } from "@shared/cardLeave";
import type { Card, CardAnswer } from "@shared/cards";
import { allowFieldOf, NOT_ALLOWED_WHY } from "@shared/integrations";
import type { ForgeWriteAsk, IntegrationAsk } from "@shared/writeAsk";
import { describe, expect, it, vi } from "vitest";
import {
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  reportTurn,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";
import type { IntegrationAskTaken } from "../integrations";
import type { SavedOrigin } from "../tasks/taskOrigin";
import { seedProject } from "../workspace/seedProject";
import type { WriteAskSent } from "./githubGateway";
import { RUN_CARD_ROWS, runCardIdOf, runRowFieldOf } from "./runCards";

fakeCrewTimersEachTest();

const RUN: SavedOrigin = {
  kind: "automation",
  ruleId: "r-intake",
  name: "Outside intake",
  run: 41,
};
const RUN_CARD = runCardIdOf("r-intake");

/** A crewmate's question with two answers, the way intake's send tasks ask which replies to post. */
const question = (n: number) => ({
  title: `Which reply goes on issue #${130 + n}?`,
  body: `<p>Issue #${130 + n} has two drafted replies.</p>`,
  asking: true,
  actions: [
    { id: "short", label: "Post the short reply", default: true },
    { id: "long", label: "Post the long reply" },
  ],
});

async function crew(count: number, extras: { run?: number } = {}) {
  const crewmates = Array.from({ length: count }, () => fakeCrewmate());
  const [first, ...rest] = crewmates;
  if (!first) throw new Error("at least one crewmate");
  const h = setup(first, { crewmates: rest });
  const ask = async (
    n: number,
    origin: SavedOrigin | undefined,
    card: Record<string, unknown> = question(n),
  ) => {
    const { taskId } = await h.supervisor.intake.commission({
      title: `Send the reply for issue #${130 + n}`,
      intent: intentOf(`send the reply for issue #${130 + n}`),
      ...(origin ? { origin } : {}),
    });
    await tick();
    const crewmate = crewmates[n] ?? first;
    const cardId = `card-${taskId}-ask`;
    await h.specs
      .find((spec) => spec.taskId === taskId)
      ?.onCard?.({ ...card, id: cardId } as never);
    await reportTurn(crewmate, taskId, "I asked which reply to post.");
    return { taskId, cardId, crewmate };
  };
  return { ...h, crewmates, ask, run: { ...RUN, ...(extras.run ? { run: extras.run } : {}) } };
}

const pick = (cardId: string, value: string): CardAnswer => ({
  name: runRowFieldOf(cardId),
  values: [value],
  changed: true,
});

const runCardOf = (cards: Card[]) => cards.find((card) => card.id === RUN_CARD);

describe("a run's card", () => {
  it("gathers the crew's questions from a rule's runs into one card titled by the rule", async () => {
    const h = await crew(3);
    const one = await h.ask(0, RUN);
    // A decision that never said it asks, as every card reads after a restart: the card store keeps no `asking`.
    const two = await h.ask(1, RUN, { ...question(1), asking: undefined });
    // A control: work the captain asked for keeps its own card.
    const theirs = await h.ask(2, undefined);

    const stack = h.cards();
    const card = runCardOf(stack);
    expect(card?.title.startsWith("Outside intake · ")).toBe(true);
    expect(card?.author).toBe("host");
    expect(card?.actions.map((action) => action.label)).toEqual(["Send my picks", "Not now"]);
    // One row per question, oldest first, each naming the task that asks.
    const rows = [...(card?.body ?? "").matchAll(/data-inf-run-row="([^"]+)"/g)].map((m) => m[1]);
    expect(rows).toEqual([one.cardId, two.cardId]);
    for (const { taskId } of [one, two])
      expect(card?.body).toContain(h.tasks.get(taskId)?.key as string);
    // The rows are drawn only there; the question the captain's work asked stays on its own.
    expect(stack.map((entry) => entry.id)).not.toContain(one.cardId);
    expect(stack.map((entry) => entry.id)).not.toContain(two.cardId);
    expect(stack.map((entry) => entry.id)).toContain(theirs.cardId);
    // The record keeps each task's own card, so its thread and gate stay its own.
    expect(h.supervisor.cards.get(one.cardId)?.taskId).toBe(one.taskId);
  });

  it("sends each row's pick through its own card, the crew's pick where the captain changed none", async () => {
    const h = await crew(2);
    const one = await h.ask(0, RUN);
    const two = await h.ask(1, RUN);
    h.supervisor.cardActions.act(RUN_CARD, "send", "chrome", {
      answers: [pick(two.cardId, "long")],
    });
    await reportTurn(one.crewmate, one.taskId, "");
    expect(h.supervisor.cards.resolutionOf(one.cardId)?.action).toBe("short");
    expect(h.supervisor.cards.resolutionOf(two.cardId)?.action).toBe("long");
    expect(runCardOf(h.cards())).toBeUndefined();
    expect(h.supervisor.cards.get(one.cardId)).toBeUndefined();
  });

  it("answers no to every row with Not now, each in its own way", async () => {
    const h = await crew(2);
    const one = await h.ask(0, RUN);
    const two = await h.ask(1, RUN, {
      ...question(1),
      actions: [...question(1).actions, { id: "skip", label: "Post nothing", declines: true }],
    });
    h.supervisor.cardActions.act(RUN_CARD, "decline", "chrome", { answers: [] });
    // The app's own Decline on a question with no way to say no, and the crewmate's own on one with it.
    expect(h.supervisor.cards.resolutionOf(one.cardId)?.action).toBe(DECLINE_ACTION_ID);
    expect(h.supervisor.cards.resolutionOf(two.cardId)?.action).toBe("skip");
  });

  it("adds a later run's rows to the card while the captain has not answered it", async () => {
    const h = await crew(2);
    const one = await h.ask(0, RUN);
    const before = runCardOf(h.cards());
    const next = await h.ask(1, { ...RUN, run: 42 });
    const after = runCardOf(h.cards());
    expect(after?.id).toBe(before?.id);
    expect(after?.lifecycleId).toBe(before?.lifecycleId);
    expect(after?.offerId).not.toBe(before?.offerId);
    expect(after?.body).toContain(`data-inf-run-row="${one.cardId}"`);
    expect(after?.body).toContain(`data-inf-run-row="${next.cardId}"`);
  });

  it(`takes answers for its first ${RUN_CARD_ROWS} rows and folds the rest, dropping none`, async () => {
    const total = RUN_CARD_ROWS + 2;
    const h = await crew(total);
    const asked = [];
    for (let n = 0; n < total; n++) asked.push(await h.ask(n, RUN));
    const card = runCardOf(h.cards());
    const radios = new Set(
      [...(card?.body ?? "").matchAll(/type="radio" name="([^"]+)"/g)].map((m) => m[1]),
    );
    expect(radios.size).toBe(RUN_CARD_ROWS);
    expect(card?.body).toContain("2 more wait for the next round");
    h.supervisor.cardActions.act(RUN_CARD, "send", "chrome", { answers: [] });
    const [first] = asked;
    if (first) await reportTurn(first.crewmate, first.taskId, "");
    for (const { cardId } of asked.slice(0, RUN_CARD_ROWS))
      expect(h.supervisor.cards.resolutionOf(cardId)?.action).toBe("short");
    // The two left come up on a fresh card, beside a count of the finished rows.
    const left = runCardOf(h.cards());
    expect(left?.lifecycleId).not.toBe(card?.lifecycleId);
    for (const { cardId } of asked.slice(RUN_CARD_ROWS))
      expect(left?.body).toContain(`data-inf-run-row="${cardId}"`);
    expect(left?.body).toContain(`${RUN_CARD_ROWS} finished`);
  });

  it("leaves a card that decides a change or needs its own controls on its own", async () => {
    const h = await crew(3);
    const fields = await h.ask(0, RUN, {
      ...question(0),
      body: '<fieldset data-inf-options-only><legend>Which?</legend><label><input type="radio" name="which" value="a" data-inf-recommended> A</label></fieldset>',
    });
    const note = await h.ask(1, RUN, {
      title: "The replies are drafted",
      body: "<p>Nothing to answer.</p>",
      actions: [],
    });
    const kept = await h.ask(2, { kind: "automation", ruleId: "r-other", name: "Nightly" });
    const stack = h.cards().map((entry) => entry.id);
    expect(stack).toContain(fields.cardId);
    expect(stack).toContain(note.cardId);
    expect(stack).not.toContain(RUN_CARD);
    // Another rule's question gets that rule's card.
    expect(stack).toContain(runCardIdOf("r-other"));
    expect(stack).not.toContain(kept.cardId);
  });

  it("refuses a click on an offer the card no longer shows", async () => {
    const h = await crew(2);
    const one = await h.ask(0, RUN);
    const shown = runCardOf(h.cards());
    await h.ask(1, { ...RUN, run: 42 });
    expect(() =>
      h.supervisor.cardActions.act(
        RUN_CARD,
        "send",
        "chrome",
        { answers: [] },
        {
          offerId: shown?.offerId,
          lifecycleId: shown?.lifecycleId,
        },
      ),
    ).toThrow();
    expect(h.supervisor.cards.get(one.cardId)).toBeDefined();
  });
});

describe("a run's card listing an unsafe data reader's approval card", () => {
  it("sends the rows it ticked through that card, and serves its words marked", async () => {
    const sent = vi.fn(
      async (_taskId: string, taken: IntegrationAskTaken): Promise<WriteAskSent> =>
        "ask" in taken
          ? {
              ok: true,
              ask: taken.ask,
              call: "",
              place: "",
              outcome: { kind: "ran" },
              answer: "ok",
            }
          : { ok: false, call: "", place: "", outcome: { kind: "refused", why: taken.refused } },
    );
    const h = setup(fakeCrewmate(), { sendTakenIntegrationAsk: sent });
    const folder = join(h.paths.fleetDir, "meter");
    mkdirSync(join(folder, ".git"), { recursive: true });
    const repo = seedProject(h.db, { id: "meter", name: "meter", path: folder, setupKind: "init" });
    h.repos.configure(repo.id, { origin: "https://github.com/octo/meter.git" });
    const { taskId } = await h.supervisor.intake.commission({
      title: "Read the waiting issues",
      intent: {
        ...intentOf("read the waiting issues and note the real ones"),
        constraints: [{ kind: "read-only" as const }],
      },
      repoId: repo.id,
      origin: RUN,
      shape: { unsafe_data_reader: true },
    });
    await tick();
    const comment: ForgeWriteAsk = {
      id: "comment",
      kind: "github",
      host: "github.com",
      place: "GitHub",
      via: "project",
      method: "POST",
      path: "/repos/octo/meter/issues/12/comments",
      body: JSON.stringify({ body: "Thanks, this reproduces." }),
      at: 1,
    };
    const note: IntegrationAsk = {
      id: "note",
      kind: "integration",
      integration: "mcp-notes",
      connection: "mcp-notes#1",
      place: "Notes",
      action: "add_note",
      label: "Add a note",
      description: "Adds a note to the end of the list.",
      effect: "changes",
      reason: "Remember issue 12 for the captain.",
      signature: "add_note:changes",
      input: JSON.stringify({ text: "Issue 12 reproduces" }),
      at: 2,
    };
    h.tasks.delivery.keepWriteAsk(taskId, comment);
    h.supervisor.integrationAsks.askForge(taskId, comment);
    h.tasks.delivery.keepWriteAsk(taskId, note);
    h.supervisor.integrationAsks.askIntegration(taskId, note);
    await tick();

    const card = runCardOf(h.cards());
    expect(card?.body).toContain('data-inf-run-row="write-ask-comment"');
    expect(card?.body).toContain("POST /repos/octo/meter/issues/12/comments");
    expect(h.cards().map((entry) => entry.id)).not.toContain("write-ask-comment");
    // A reader's words reach an agent marked, here as on its own card.
    expect(h.supervisor.cards.threads.readerCard(card as Card)).toBe(true);

    h.supervisor.cardActions.act(
      RUN_CARD,
      "send",
      "chrome",
      {
        answers: [
          { name: allowFieldOf("comment"), values: ["allow"], changed: false },
          { name: allowFieldOf("note"), values: [], changed: true },
          pick("write-ask-comment", "once"),
        ],
      },
      { id: "gesture-0001", lifecycleId: card?.lifecycleId, offerId: card?.offerId },
    );
    await tick();
    await tick();
    expect(sent.mock.calls.map(([, taken]) => ("ask" in taken ? taken.ask.id : "-"))).toEqual([
      "comment",
    ]);
    const left = h.tasks.get(taskId)?.delivery?.writeAsks?.find((ask) => ask.id === "note");
    expect(left?.outcome).toEqual({ kind: "refused", why: NOT_ALLOWED_WHY });
    expect(runCardOf(h.cards())).toBeUndefined();
  });
});
