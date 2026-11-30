import { TAG_LOOK_MINUTES } from "@shared/tagExpression";
import type { IntegrationEventSpec } from "./binding";

/**
 * Events the app itself tells, listed beside the integrations' events so
 * Settings → Automation and the agents' integrations tool name them
 * (docs/automation.md, "A task closes" and "Work reaches a tag"). Nothing is connected for them:
 * they are always there. Each is declared here and looked at by its owner,
 * the task events by `taskEvents` (src/core/orchestrator/taskEvents.ts).
 */
export type AppEventSource = {
  /** The id a rule keeps, like an integration's. */
  id: string;
  name: string;
  events: readonly IntegrationEventSpec[];
};

export const TASK_EVENTS_ID = "tasks";

const TASK_FILTERS: IntegrationEventSpec["filters"] = [
  { name: "task", label: "Task", required: true },
];

export const TASK_CLOSED_EVENT: IntegrationEventSpec = {
  name: "task_closed",
  label: "A task closes",
  description:
    "The named task closed, whatever closed it: merged, done, dropped or replaced. A task the record no longer holds counts as closed. Name the task by its key in the task filter; the rule runs once it is closed.",
  // Every minute, the cadence's floor; a close also looks at once.
  every: 1,
  filters: TASK_FILTERS,
  atOnce: true,
};

export const TASK_TAGGED_EVENT: IntegrationEventSpec = {
  name: "task_tagged",
  // i18n-exempt: the agents' name for the event; Settings shows the catalog's words
  label: "Work reaches a tag",
  // i18n-exempt: served to the agents, never shown to a person
  description:
    "One of the project's tags holds every merged part of the named tasks: each merge commit is in that tag's history, which Infinitary reads with git. Name the tasks by their keys in the tasks filter, separated by commas; a parent stands for its merged parts. The optional tag filter is a regular expression the tag's name must match, such as ^v[0-9] for one kind of tag: name a kind of tag, never a predicted tag name. The rule runs once, naming the earliest such tag. Work that closed with nothing merged never reaches a tag.",
  every: TAG_LOOK_MINUTES,
  // i18n-exempt: the agents' names for the filters; Settings shows the catalog's words
  filters: [
    { name: "tasks", label: "Tasks", required: true },
    { name: "tag", label: "Tag" },
  ],
  atOnce: true,
};

export const APP_EVENTS: readonly AppEventSource[] = [
  {
    id: TASK_EVENTS_ID,
    name: "Tasks",
    events: [TASK_CLOSED_EVENT, TASK_TAGGED_EVENT],
  },
];

export function appEventSource(integration: string): AppEventSource | undefined {
  const wanted = integration.trim().toLowerCase();
  return APP_EVENTS.find((source) => source.id === wanted || source.name.toLowerCase() === wanted);
}
