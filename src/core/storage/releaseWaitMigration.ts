import type { AppDatabase } from "./db";

/**
 * Tag waits replace the release check and first releases (INF-7716's
 * approved plan, Part 3; docs/saved-data-compatibility.md, "Release waits
 * moved to tags"). Once, at the first start of a build with this step:
 *
 * - each rule and hold on `tasks/task_released` waits on `tasks/task_tagged`
 *   instead, naming the same task in the `tasks` filter and no tag
 *   expression, so the first tag of any kind ends it. When a rule's run
 *   already delivered the release of the task it names now, that run's
 *   receipt (`released:<task id>:<version>`) takes the tag event's id
 *   (`tagged:<task id>`), so the scheduler counts the tag as carried and the
 *   rule never runs its prompt again, even once resumed; pointed at other
 *   work, its new event id is new to it. Such a rule still enabled is
 *   paused rather than completed, because the scheduler deletes a completed
 *   rule with its run history, which stays. A release carried for
 *   a task the rule named before an edit, or in a run that never reached a
 *   turn - one the event screen kept, one an edit recalled, or one waiting
 *   whose inbox message a cleared conversation took - leaves it waiting, as
 *   does a rule that names no task;
 * - each side-effect task whose moment was `release` gets moment `tag`;
 * - the host's release checks lose the `in_place` facts only they carried,
 *   and one still open is dropped with its open cards retired as a drop
 *   retires them, since nothing files or closes checks now.
 *
 * Every rule, run, moment and check it changes is listed in
 * `release_wait_backfill` with the saved value before it (a rule's filter
 * and state, a run's events, a task's placement request or workspace
 * facts); a dropped
 * check's close and its retired cards are not, and stay
 * (docs/saved-data-compatibility.md, "Release waits moved to tags").
 * `ScheduleStore` writes the rules and `TaskService` the tasks after this;
 * no published view reads the values it changes. A `delivery.firstRelease`
 * already saved stays where it is, and nothing reads it.
 */
export function moveReleaseWaitsToTags(db: AppDatabase): void {
  // i18n-exempt: SQL, never shown
  db.exec(`
    CREATE TABLE IF NOT EXISTS release_wait_backfill (
      kind TEXT NOT NULL,
      row_id TEXT NOT NULL,
      saved TEXT,
      migrated_at INTEGER NOT NULL,
      PRIMARY KEY (kind, row_id)
    ) WITHOUT ROWID;
  `);
  const now = Date.now();
  // i18n-exempt: SQL, never shown
  const log = db.prepare(
    "INSERT OR IGNORE INTO release_wait_backfill (kind, row_id, saved, migrated_at) VALUES (?, ?, ?, ?)",
  );

  // i18n-exempt: SQL, never shown
  const rules = db
    .prepare(
      `SELECT id, event_filter, state FROM schedules
       WHERE event_integration = 'tasks' AND event_name = 'task_released'`,
    )
    .all() as { id: string; event_filter: string | null; state: string }[];
  // A run reached a turn when handled, or while waiting with its inbox
  // message still there; one saved before deliveries were tracked counts too.
  // i18n-exempt: SQL, never shown
  const runs = db.prepare(
    `SELECT id, events FROM schedule_runs WHERE schedule_id = ? AND events IS NOT NULL
     AND (delivery IS NULL OR delivery = 'handled'
       OR (delivery = 'waiting' AND inbox_id IN (SELECT id FROM inbox)))`,
  );
  // i18n-exempt: SQL, never shown
  const byId = db.prepare("SELECT id FROM tasks WHERE id = ?");
  // i18n-exempt: SQL, never shown
  const byKey = db.prepare("SELECT id FROM tasks WHERE key = ?");
  // The task a saved filter names, as `TaskWriter.resolve` reads it at runtime: trimmed, by id, then by key in any case.
  const taskOf = (ref: string): string | undefined => {
    const trimmed = ref.trim();
    if (!trimmed) return undefined;
    return (
      (byId.get(trimmed) as { id: string } | undefined)?.id ??
      (byKey.get(trimmed.toUpperCase()) as { id: string } | undefined)?.id
    );
  };
  // A release event's id was `released:<task id>:<version>`; a run's events
  // are a JSON list of items with an `id`, and one not in that shape carried
  // nothing, as did an item the event screen kept from the first mate.
  // The run that delivered the named task's release, with its events and that task's id.
  const delivered = (
    id: string,
    ref: string | undefined,
  ): { run: number; items: { id: string }[]; at: number; task: string } | undefined => {
    const task = ref ? taskOf(ref) : undefined;
    if (!task) return undefined;
    for (const run of runs.all(id) as { id: number; events: string }[]) {
      let items: unknown;
      try {
        items = JSON.parse(run.events);
      } catch {
        continue;
      }
      if (!Array.isArray(items)) continue;
      const at = items.findIndex(
        (item) =>
          typeof item?.id === "string" &&
          item.id.startsWith(`released:${task}:`) &&
          item.screened !== true,
      );
      if (at >= 0) return { run: run.id, items, at, task };
    }
    return undefined;
  };
  // i18n-exempt: SQL, never shown
  const receipt = db.prepare("UPDATE schedule_runs SET events = ? WHERE id = ?");
  // i18n-exempt: SQL, never shown
  const pause = db.prepare("UPDATE schedules SET state = 'paused' WHERE id = ?");
  // i18n-exempt: SQL, never shown
  const retarget = db.prepare(
    "UPDATE schedules SET event_name = 'task_tagged', event_filter = ? WHERE id = ?",
  );
  for (const rule of rules) {
    const task = savedFilterTask(rule.event_filter);
    log.run("rule", rule.id, JSON.stringify({ filter: rule.event_filter, state: rule.state }), now);
    retarget.run(JSON.stringify(task === undefined ? {} : { tasks: task }), rule.id);
    const found = delivered(rule.id, task);
    if (!found) continue;
    const before = JSON.stringify(found.items);
    found.items[found.at] = { ...found.items[found.at], id: `tagged:${found.task}` };
    log.run("run", String(found.run), before, now);
    receipt.run(JSON.stringify(found.items), found.run);
    if (rule.state === "enabled") pause.run(rule.id);
  }

  // A task's moment is saved in its placement request, a release check's
  // facts in its workspace facts (`TaskOwnedShapeStore`).
  // i18n-exempt: SQL, never shown
  const moments = db
    .prepare(
      `SELECT task_id, value_json FROM task_placement_requests
       WHERE json_valid(value_json) AND json_extract(value_json, '$.side_effect_moment') = 'release'`,
    )
    .all() as { task_id: string; value_json: string }[];
  // i18n-exempt: SQL, never shown
  const moveMoment = db.prepare(
    `UPDATE task_placement_requests SET value_json = json_set(value_json, '$.side_effect_moment', 'tag')
     WHERE task_id = ?`,
  );
  for (const row of moments) {
    log.run("moment", row.task_id, row.value_json, now);
    moveMoment.run(row.task_id);
  }

  // i18n-exempt: SQL, never shown
  const checks = db
    .prepare(
      `SELECT w.task_id, w.value_json, t.status FROM task_workspace_facts w
       JOIN tasks t ON t.id = w.task_id
       WHERE json_valid(w.value_json) AND json_type(w.value_json, '$.in_place.release') IS NOT NULL`,
    )
    .all() as { task_id: string; value_json: string; status: string }[];
  // i18n-exempt: SQL, never shown
  const forget = db.prepare(
    "UPDATE task_workspace_facts SET value_json = json_remove(value_json, '$.in_place') WHERE task_id = ?",
  );
  // i18n-exempt: SQL, never shown
  const empty = db.prepare(
    "DELETE FROM task_workspace_facts WHERE task_id = ? AND value_json = '{}'",
  );
  // i18n-exempt: SQL, never shown
  const drop = db.prepare(
    `UPDATE tasks SET status = 'dropped', activity = NULL, closed_reason = 'superseded',
       closed_at = ?, updated_at = ?
     WHERE id = ?`,
  );
  // i18n-exempt: the step's status line, saved once in English as earlier migrations' lines are
  const event = db.prepare(
    `INSERT INTO task_events (task_id, at, actor, kind, text, data_json, feed)
     VALUES (?, ?, 'host', 'status', 'release checks are retired; a tag wait reads the project''s tags instead', ?, 0)`,
  );
  // The cards a drop retires (`CardService.retireTaskCards`, reason `obsolete`).
  // i18n-exempt: SQL, never shown
  const retire = db.prepare(
    "UPDATE cards SET resolved_at = ?, chosen_action = 'obsolete' WHERE task_id = ? AND resolved_at IS NULL",
  );
  for (const row of checks) {
    log.run("check", row.task_id, row.value_json, now);
    forget.run(row.task_id);
    empty.run(row.task_id);
    if (row.status === "open" || row.status === "active") {
      drop.run(now, now, row.task_id);
      event.run(row.task_id, now, JSON.stringify({ status: "dropped", reason: "superseded" }));
      retire.run(now, row.task_id);
    }
  }
}

/** The task a saved `task_released` filter named, by key or id. */
function savedFilterTask(saved: string | null): string | undefined {
  if (!saved) return undefined;
  try {
    const filter = JSON.parse(saved) as { task?: unknown };
    return typeof filter.task === "string" && filter.task.trim() ? filter.task : undefined;
  } catch {
    return undefined;
  }
}
