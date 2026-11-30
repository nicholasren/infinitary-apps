import type { ActionActor } from "@shared/actions";
import type { AutomationSpec } from "@shared/automation";
import * as m from "@shared/i18n/messages.generated";
import { contractChange, listsChange } from "./contractChanges";

/**
 * A schedule's further times of day (`automation-several-times.md`). An
 * older view reads a schedule strictly, so one rule holding `alsoAt` would
 * leave its whole automation list unreadable; it reads every other rule as
 * before, and is refused a change to a rule it cannot show, which would
 * otherwise save it with its first time alone (`keepSeveralTimes`).
 */
export const AUTOMATION_SEVERAL_TIMES = contractChange("automation-several-times");

type Listed = { rules?: readonly { id?: unknown; spec?: object }[] };

const severalTimes = (rule: { spec?: object }) =>
  rule.spec !== undefined && "alsoAt" in rule.spec && rule.spec.alsoAt !== undefined;

/** The automation list without the rules a view from before the change cannot read. */
export function automationFor(
  channel: string,
  value: unknown,
  changes: readonly string[] | null | undefined,
): unknown {
  if (channel !== "inf:automation:list" || listsChange(changes, AUTOMATION_SEVERAL_TIMES))
    return value;
  const list = value as Listed;
  if (!list || !Array.isArray(list.rules)) return value;
  return { ...list, rules: list.rules.filter((rule) => !severalTimes(rule)) };
}

/** The changes that name an existing rule by its id, first in their request. */
const RULE_CHANGES = new Set([
  "inf:automation:save",
  "inf:automation:state",
  "inf:automation:delete",
  "inf:automation:notes-save",
]);

/**
 * Refuses a paired view from before the change a change to a rule that runs
 * at several times a day, read just as the change is made: its save would
 * keep the first time alone. Another device may add times while that view's
 * edit is open, so the list it read proves nothing.
 */
export function keepSeveralTimes(
  channel: string,
  args: readonly unknown[],
  actor: ActionActor,
  rules: () => readonly { id: string; spec: AutomationSpec }[],
): void {
  if (!RULE_CHANGES.has(channel) || actor.kind !== "captain" || !actor.view) return;
  if (listsChange(actor.viewChanges, AUTOMATION_SEVERAL_TIMES)) return;
  const first = args[0];
  const id = typeof first === "string" ? first : (first as { id?: string } | undefined)?.id;
  const rule = id === undefined ? undefined : rules().find((each) => each.id === id);
  if (rule && severalTimes(rule)) throw new Error(m.settingsAutomationUpdateForTimes());
}
