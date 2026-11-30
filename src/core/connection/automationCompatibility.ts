import * as m from "@shared/i18n/messages.generated";
import { contractChange, listsChange } from "./contractChanges";

/**
 * A schedule's further times of day (`automation-several-times.md`). An
 * older view reads a schedule strictly, so one rule holding `alsoAt` would
 * leave its whole automation list unreadable; it reads every other rule as
 * before, and is refused a change to a rule it cannot show, which would
 * otherwise save it with its first time alone.
 */
export const AUTOMATION_SEVERAL_TIMES = contractChange("automation-several-times");

/** The changes that name an existing rule by its id, first in their request. */
const RULE_CHANGES = new Set([
  "inf:automation:save",
  "inf:automation:state",
  "inf:automation:delete",
  "inf:automation:notes-save",
]);

type Listed = { rules?: readonly { id?: unknown; spec?: { alsoAt?: unknown } }[] };

const severalTimes = (rule: { spec?: { alsoAt?: unknown } }) => rule.spec?.alsoAt !== undefined;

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

/**
 * Why a view from before the change may not make this change: it names a rule
 * that runs at several times a day. `list` reads the rules as they stand.
 */
export async function automationRefusal(
  channel: string,
  args: unknown,
  changes: readonly string[] | null | undefined,
  list: () => Promise<unknown>,
): Promise<string | undefined> {
  if (!RULE_CHANGES.has(channel) || listsChange(changes, AUTOMATION_SEVERAL_TIMES)) return;
  const first = Array.isArray(args) ? args[0] : undefined;
  const id =
    typeof first === "string"
      ? first
      : first && typeof first === "object"
        ? (first as { id?: unknown }).id
        : undefined;
  if (typeof id !== "string") return;
  const rules = (await list()) as Listed;
  const rule = rules?.rules?.find((each) => each.id === id);
  if (!rule || !severalTimes(rule)) return;
  return m.settingsAutomationUpdateForTimes();
}
