# A schedule may run at several times a day

INF-7712's plan, part 4, as the captain approved it: one automation rule runs a job several times a day, so a job such as outside intake keeps one page of notes and one history instead of one rule per time.
`schedule_prompt`'s description now says `daily_at` takes one HH:MM time or several comma-separated, which saves one rule that runs at each; its home is that tool description, and no other text repeats it.
The rule's spec, which `app_change` `automation-edit` and `app_state`'s schedule read take, gains the optional `alsoAt` list of further times on a daily or weekly schedule.
The words the first mate reads for such a rule name every time, such as "every day at 09:00, 14:00 and 20:00 (America/Los_Angeles)".
