import type { AppDatabase } from "./db";

/**
 * Tag waits replace the release check and first releases (INF-7716's
 * approved plan, Part 3; docs/saved-data-compatibility.md, "Release waits
 * moved to tags"). Once, at the first start of a build with this step:
 *
 * - each rule and hold on `tasks/task_released` waits on `tasks/task_tagged`
 *   instead, naming the same task in the `tasks` filter and no tag
 *   expression, so the first tag of any kind ends it;
 * - each side-effect task whose moment was `release` gets moment `tag`;
 * - the host's release checks lose the `in_place` facts only they carried,
 *   and one still open is dropped, since nothing files or closes them now.
 *
 * Every row it changes is listed in `release_wait_backfill` with the saved
 * value before it (a rule's filter, or a task's placement request or
 * workspace facts), so the step can be undone; a dropped check keeps its
 * status event. `ScheduleStore` writes the rules and `TaskService` the
 * tasks after this; no published view reads the
 * values it changes. A `delivery.firstRelease` already saved stays where it
 * is, and nothing reads it.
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
      `SELECT id, event_filter FROM schedules
       WHERE event_integration = 'tasks' AND event_name = 'task_released'`,
    )
    .all() as { id: string; event_filter: string | null }[];
  // i18n-exempt: SQL, never shown
  const retarget = db.prepare(
    "UPDATE schedules SET event_name = 'task_tagged', event_filter = ? WHERE id = ?",
  );
  for (const rule of rules) {
    const task = savedFilterTask(rule.event_filter);
    log.run("rule", rule.id, rule.event_filter, now);
    retarget.run(JSON.stringify(task === undefined ? {} : { tasks: task }), rule.id);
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
  for (const row of checks) {
    log.run("check", row.task_id, row.value_json, now);
    forget.run(row.task_id);
    empty.run(row.task_id);
    if (row.status === "open" || row.status === "active") {
      drop.run(now, now, row.task_id);
      event.run(row.task_id, now, JSON.stringify({ status: "dropped", reason: "superseded" }));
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
