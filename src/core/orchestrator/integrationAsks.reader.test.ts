/**
 * The unsafe data reader's one approval card (docs/forge.md, "A reader's
 * writes"; docs/integrations.md, "A reader's integrations"): its kept write
 * where its project lives and its kept integration call share one card with
 * only Not now and Only this time, and one click runs the ticked rows once;
 * and only a reader's session gets the typed integration tools, which reach
 * its reader rules. Each case drives a real CrewSupervisor through the crew harness.
 * INF-6776's approved plan, part 2: Don't file on an issue's Build row holds
 * back that click's reply to the same issue, and the reader hears why.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { allowFieldOf, INTEGRATION_APPROVAL_WORDS, NOT_ALLOWED_WHY } from "@shared/integrations";
import {
  type BuildRowAsk,
  buildRowFieldOf,
  type ForgeWriteAsk,
  type IntegrationAsk,
} from "@shared/writeAsk";
import { describe, expect, it, vi } from "vitest";
import {
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";
import type { IntegrationAskTaken, TaskIntegrations } from "../integrations";
import { seedProject } from "../workspace/seedProject";
import type { CrewmateSpec } from "./crewSession";
import type { WriteAskSent } from "./githubGateway";

fakeCrewTimersEachTest();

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
const read: IntegrationAsk = {
  ...note,
  id: "read",
  action: "list_notes",
  label: "List notes",
  effect: "reads",
  reason: "Check what the captain already noted.",
  input: "{}",
  at: 3,
};

describe("an unsafe data reader's one approval card", () => {
  it("lists its write and its integration calls as ticked rows, and runs the ticked ones once", async () => {
    const sent = vi.fn(
      async (
        _taskId: string,
        taken: IntegrationAskTaken,
        _choice: string,
      ): Promise<WriteAskSent> =>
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
    const crewmate = fakeCrewmate();
    const h = setup(crewmate, { sendTakenIntegrationAsk: sent });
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
      shape: { unsafe_data_reader: true },
    });
    await tick();

    h.tasks.delivery.keepWriteAsk(taskId, comment);
    expect(h.supervisor.integrationAsks.askForge(taskId, comment)).toBe(false);
    for (const ask of [note, read]) {
      h.tasks.delivery.keepWriteAsk(taskId, ask);
      expect(h.supervisor.integrationAsks.askIntegration(taskId, ask)).toBe(true);
    }
    await tick();

    const cards = h.supervisor.cards.snapshot().filter((card) => card.taskId === taskId);
    expect(cards.map((card) => card.id)).toEqual(["write-ask-comment"]);
    const card = cards[0];
    expect(card?.title).toBe("Allow these calls?");
    expect(card?.actions.map((action) => action.label)).toEqual([
      INTEGRATION_APPROVAL_WORDS.deny,
      INTEGRATION_APPROVAL_WORDS.once,
    ]);
    expect(card?.body).toContain("POST /repos/octo/meter/issues/12/comments");
    // Each integration row says whether it reads, changes or sends, and names
    // its reason as the crewmate's words, since that model reads strangers'.
    const row = (id: string) => card?.body.split(`data-inf-ask-row="${id}"`)[1]?.split("</li>")[0];
    expect(row("note")).toContain("Notes: Add a note");
    expect(row("note")).toContain(
      "Changes something outside your project. Adds a note to the end of the list.",
    );
    expect(row("note")).toContain("Issue 12 reproduces");
    expect(row("note")).toContain(
      "Why, in the crewmate's words: Remember issue 12 for the captain.",
    );
    expect(row("read")).toContain("Notes: List notes");
    expect(row("read")).toContain("Reads and changes nothing.");
    expect(row("comment")).not.toContain("Reads and changes nothing.");

    expect(
      h.supervisor.cardActions.act(
        "write-ask-comment",
        "once",
        "chrome",
        {
          answers: [
            { name: allowFieldOf("comment"), values: ["allow"], changed: false },
            { name: allowFieldOf("note"), values: [], changed: true },
            { name: allowFieldOf("read"), values: ["allow"], changed: false },
          ],
        },
        { id: "gesture-0001", lifecycleId: card?.lifecycleId, offerId: card?.offerId },
      ),
    ).toEqual({});
    await tick();
    await tick();

    expect(
      sent.mock.calls.map(
        ([, taken, choice]) => `${"ask" in taken ? taken.ask.id : "-"} ${choice}`,
      ),
    ).toEqual(["comment once", "read once"]);
    const left = h.tasks.get(taskId)?.delivery?.writeAsks?.find((ask) => ask.id === "note");
    expect(left?.outcome).toEqual({ kind: "refused", why: NOT_ALLOWED_WHY, declined: true });
    expect(h.supervisor.cards.get("write-ask-comment")).toBeUndefined();
  });
});

describe("Don't file on a reader's Build row", () => {
  it("holds back the same click's reply to that issue and sends the reply to another", async () => {
    const sent = vi.fn(
      async (_taskId: string, taken: IntegrationAskTaken): Promise<WriteAskSent> =>
        "ask" in taken
          ? {
              ok: true,
              ask: taken.ask,
              call: "",
              place: "GitHub",
              outcome: { kind: "answered", status: 201, requestId: null },
            }
          : { ok: false, call: "", place: "", outcome: { kind: "refused", why: taken.refused } },
    );
    const crewmate = fakeCrewmate();
    const h = setup(crewmate, { sendTakenIntegrationAsk: sent });
    const folder = join(h.paths.fleetDir, "meter");
    mkdirSync(join(folder, ".git"), { recursive: true });
    const repo = seedProject(h.db, { id: "meter", name: "meter", path: folder, setupKind: "init" });
    h.repos.configure(repo.id, { origin: "https://github.com/octo/meter.git" });
    const { taskId } = await h.supervisor.intake.commission({
      title: "Read the waiting issues",
      intent: {
        ...intentOf("read the waiting issues and draft a reply to each"),
        constraints: [{ kind: "read-only" as const }],
      },
      repoId: repo.id,
      shape: { unsafe_data_reader: true },
    });
    await tick();

    const other: ForgeWriteAsk = {
      ...comment,
      id: "other",
      path: "/repos/octo/meter/issues/13/comments",
      body: JSON.stringify({ body: "Thanks, this is a question we can answer." }),
      at: 2,
    };
    const row: BuildRowAsk = {
      id: "row",
      kind: "build",
      place: "GitHub",
      issue: 12,
      issueUrl: "https://github.com/octo/meter/issues/12",
      start: "reproduce",
      title: "Reproduce the meter's stuck reading",
      goal: "The meter's reading updates within a minute after it wakes from sleep.",
      why: "The reporter sees the same reading for an hour after the meter wakes.",
      at: 3,
    };
    for (const ask of [comment, other, row]) {
      h.tasks.delivery.keepWriteAsk(taskId, ask);
      h.supervisor.integrationAsks.askForge(taskId, ask);
    }
    await tick();
    const card = h.supervisor.cards.get("write-ask-comment");
    expect(card?.body).toContain("POST /repos/octo/meter/issues/13/comments");
    expect(card?.body).toContain("data-inf-build-row");

    h.supervisor.cardActions.act(
      "write-ask-comment",
      "once",
      "chrome",
      {
        answers: [
          { name: allowFieldOf("comment"), values: ["allow"], changed: false },
          { name: allowFieldOf("other"), values: ["allow"], changed: false },
          { name: allowFieldOf("row"), values: ["allow"], changed: false },
          { name: buildRowFieldOf("row"), values: ["skip"], changed: true },
        ],
      },
      { id: "gesture-0002", lifecycleId: card?.lifecycleId, offerId: card?.offerId },
    );
    await tick();
    await tick();

    expect(sent.mock.calls.map(([, taken]) => ("ask" in taken ? taken.ask.id : "-"))).toEqual([
      "other",
    ]);
    const outcome = (id: string) =>
      h.tasks.get(taskId)?.delivery?.writeAsks?.find((ask) => ask.id === id)?.outcome;
    const held =
      "The captain chose Don't file for issue #12's Build row on the same card, so the app held back this write to issue #12. Nothing was sent.";
    expect(outcome("comment")).toEqual({
      kind: "refused",
      why: `${held} If the issue still needs a reply, write a new one that fits the captain's choice not to file the work.`,
    });
    expect(outcome("row")).toEqual({
      kind: "refused",
      why: "The captain chose Don't file. Nothing was filed.",
    });
    expect(h.tasks.list().filter((task) => task.id !== taskId)).toEqual([]);
    const heard = [...crewmate.steer.mock.calls.map(([text]) => text), ...crewmate.promptCalls]
      .filter((text) => text.includes("write-answered") || text.includes("ask comment"))
      .join("\n");
    expect(heard).toContain(held);
  });
});

describe("an unsafe data reader's integration tools", () => {
  it("reach the reader's rules for a reader, and are absent for any other crewmate", async () => {
    const reached: string[] = [];
    const reach = (who: string): TaskIntegrations => ({
      list: async () => [{ name: "Notes", by: who }],
      show: async (name) => ({ name, by: who }),
      call: async (name, action, _input, _signal, reason) => {
        reached.push(`${who} ${name} ${action} ${reason}`);
        return { text: `${who} answered` };
      },
    });
    const crewmate = fakeCrewmate();
    const h = setup(crewmate, {
      integrations: { forTask: () => reach("task"), forReader: () => reach("reader") },
    });
    const folder = join(h.paths.fleetDir, "meter");
    mkdirSync(join(folder, ".git"), { recursive: true });
    const repo = seedProject(h.db, { id: "meter", name: "meter", path: folder, setupKind: "init" });
    h.repos.configure(repo.id, { origin: "https://github.com/octo/meter.git" });
    await h.supervisor.intake.commission({
      title: "Read the waiting issues",
      intent: {
        ...intentOf("read the waiting issues and note the real ones"),
        constraints: [{ kind: "read-only" as const }],
      },
      repoId: repo.id,
      shape: { unsafe_data_reader: true },
    });
    await tick();
    const reader = h.specs.at(-1) as CrewmateSpec;
    expect(await reader.onIntegrations?.({})).toBe(
      JSON.stringify({ integrations: [{ name: "Notes", by: "reader" }] }),
    );
    expect(
      await reader.onUseIntegration?.({
        name: "Notes",
        action: "list_notes",
        reason: "Check notes.",
      }),
    ).toBe("reader answered");
    expect(reached).toEqual(["reader Notes list_notes Check notes."]);

    await h.supervisor.intake.commission({
      title: "Fix the meter",
      intent: intentOf("fix the meter"),
      repoId: repo.id,
    });
    await tick();
    const ordinary = h.specs.at(-1) as CrewmateSpec;
    expect(ordinary).not.toBe(reader);
    expect(ordinary.onIntegrations).toBeUndefined();
    expect(ordinary.onUseIntegration).toBeUndefined();
  });
});
