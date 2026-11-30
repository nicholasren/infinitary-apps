# Tag waits replace the release check and first-release reports

Part 3 of the captain's approved plan to record the first release of all merged work, built from its Approve and build.
The host no longer files a release check, a crewmate no longer reports a first release, and the record no longer keeps one: whether merged work shipped is read from the tags the project made, which a tag wait and a task read's `first_tag` already give.
A side-effect task's moment `release` is gone; `tag` is its successor, and saved release moments, watches and holds move to tags once, at the app's start.

What the first mate is now told:

- The core's side-effect rule files the outside action with moment `tag` when the project tags what it ships, with `moment_tag` matching the tags of the product the work ships in, else `merge`.
  When that task reports waiting, the first mate holds it on `tasks/task_tagged`, naming the work and that product's tag expression, instead of `tasks/task_released`.
- The core says to answer whether merged work shipped from the read's `first_tag`, saying a tag is only what the project tagged, and, in a project with no tags, that a tag wait needs its releases tagged.
- `create_task`'s and `update_task`'s `moment` take `tag` or `merge`; the `moment` description names the tag moment only.
- The app's own events list "A task closes" and "Work reaches a tag"; "Work ships in a release" (`tasks/task_released`) is gone.
- A merged task's `tasks` read no longer gives `first_release`.
- The `tasks` query's `skip` no longer mentions recording releases.

What a crewmate is now told:

- `report` takes no `first_release`.
- A side-effect task's brief names each merged wait's merge commit rather than its first release, a tag-moment task's brief names the tag that started it, and its merge-moment line says to report when the words name a release or a tag and no tag holds the work yet, so the first mate holds it until the work reaches a tag.
- An unsafe data reader's linked-issue section names each linked task's merge commit and the first tag in the project's folder holding it, or that no tag there holds it, and says the folder's tags can lag where the project lives, rather than its first release.
- The Outside work items runbook's guide picks moment `tag` where the project tags what it ships, and its crew section replies with the tag that started the task.

Each rule this revision adds names its one home:

- Filing a side-effect task with moment `tag` and holding it on `tasks/task_tagged`: the core.
- Answering from `first_tag` and the no-tags answer: the core.
- What the tag moment does: `create_task`'s `moment`.

The marked list from `node scripts/served-sentences.ts`:

Crewmate:

1. tool report · first_release, "After verifying a published release, report each included merged task, internal ones too, with its earliest release, page and evidence of membership and first publication.": dropped, with the parameter.
2. tool report · first_release, "Collect every key with tasks skip; report each earliest-release group.": dropped, with the parameter.
3. tool report · first_release, "Arrange missing verification; never infer from merge time or call unknown unshipped.": dropped, with the parameter.
4. tool report · first_release, "Existing attribution stays unless corrects names the previous version and evidence explains the correction.": dropped, with the parameter.
5. tool tasks · skip: kept; it dropped "collect all keys before recording releases", which only served the first-release report.

First mate:

1. prompt, the side-effect filing sentence: kept; it says all it did, with moment `tag` and `moment_tag` in place of moment `release`.
2. prompt, the hold sentence: kept; it holds on `task_tagged` with the product's tag expression in place of `task_released`.
3. tool create_task · moment: kept; the tag moment replaces the release moment.
4. tool tasks · skip: kept, as for the crewmate.

The fixed context shrinks: the removed `first_release` parameter cost more than the core's added sentence, about 40 tokens.
